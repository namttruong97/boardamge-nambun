"""BoardGameGeek XML API2 integration for auto-filling boardgame metadata."""

from __future__ import annotations

import html
import os
import re
import xml.etree.ElementTree as ET

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query

from database import get_connection
from routers.inventory import require_admin

router = APIRouter(prefix="/api/admin/bgg", tags=["bgg"], dependencies=[Depends(require_admin)])

BGG_API_BASE = "https://boardgamegeek.com/xmlapi2"
BGG_USER_AGENT = "BoardgameNamBun/1.0 (https://boardgamegeek.com)"


def _get_bgg_token() -> str:
    with get_connection() as conn:
        row = conn.execute(
            "SELECT value FROM settings WHERE key = 'bgg_api_token'"
        ).fetchone()
        token = (row["value"] if row else "").strip()
    if not token:
        token = os.getenv("BGG_API_TOKEN", "").strip()
    if not token:
        raise HTTPException(
            status_code=400,
            detail=(
                "Chưa cấu hình BoardGameGeek API Token. "
                "Vui lòng tạo token miễn phí tại boardgamegeek.com/applications "
                "và nhập vào Tab Cài đặt."
            ),
        )
    return token


def _bgg_headers(token: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {token}",
        "User-Agent": BGG_USER_AGENT,
        "Accept": "application/xml",
    }


def _clean_description(raw: str) -> str:
    if not raw:
        return ""
    text = html.unescape(raw)
    text = re.sub(r"<br\s*/?>", "\n", text, flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    if len(text) > 700:
        text = text[:697].rstrip() + "..."
    return text


def _format_players(min_p: str | None, max_p: str | None) -> str:
    if min_p and max_p:
        return f"{min_p} người" if min_p == max_p else f"{min_p}–{max_p} người"
    if min_p:
        return f"{min_p}+ người"
    if max_p:
        return f"1–{max_p} người"
    return ""


def _format_playtime(min_t: str | None, max_t: str | None, playing_t: str | None) -> str:
    if min_t and max_t and min_t != "0" and max_t != "0":
        return f"{min_t} phút" if min_t == max_t else f"{min_t}–{max_t} phút"
    if playing_t and playing_t != "0":
        return f"{playing_t} phút"
    return ""


def parse_bgg_search_xml(xml_text: str, query: str = "") -> list[dict]:
    root = ET.fromstring(xml_text)
    results: list[dict] = []
    q_lower = query.strip().lower()

    for item in root.findall("item"):
        bgg_id = item.attrib.get("id")
        if not bgg_id:
            continue
        name_el = item.find("name[@type='primary']")
        if name_el is None:
            name_el = item.find("name")
        if name_el is None:
            continue
        name = (name_el.attrib.get("value") or "").strip()
        if not name:
            continue
        year_el = item.find("yearpublished")
        year = year_el.attrib.get("value") if year_el is not None else None
        results.append(
            {
                "id": int(bgg_id),
                "name": name,
                "year_published": int(year) if year and year.isdigit() else None,
            }
        )

    if q_lower:
        results.sort(
            key=lambda r: (
                0 if r["name"].lower() == q_lower else 1 if r["name"].lower().startswith(q_lower) else 2,
                len(r["name"]),
            )
        )
    return results[:15]


def _attr_val(item: ET.Element, tag: str) -> str | None:
    el = item.find(tag)
    return el.attrib.get("value") if el is not None else None


def parse_bgg_thing_xml(xml_text: str) -> dict:
    root = ET.fromstring(xml_text)
    item = root.find("item")
    if item is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy tựa game này trên BoardGameGeek.")

    bgg_id = int(item.attrib["id"])
    name_el = item.find("name[@type='primary']")
    if name_el is None:
        name_el = item.find("name")
    name = (name_el.attrib.get("value") if name_el is not None else "") or ""

    year_el = item.find("yearpublished")
    year_published = (
        int(year_el.attrib["value"])
        if year_el is not None and (year_el.attrib.get("value") or "").isdigit()
        else None
    )

    image_url = (item.findtext("image") or item.findtext("thumbnail") or "").strip()
    description = _clean_description(item.findtext("description") or "")

    min_p = _attr_val(item, "minplayers")
    max_p = _attr_val(item, "maxplayers")
    players = _format_players(min_p, max_p)

    min_t = _attr_val(item, "minplaytime")
    max_t = _attr_val(item, "maxplaytime")
    playing_t = _attr_val(item, "playingtime")
    playtime = _format_playtime(min_t, max_t, playing_t)

    categories = [
        el.attrib.get("value", "").strip()
        for el in item.findall("link[@type='boardgamecategory']")
        if el.attrib.get("value")
    ][:3]

    # BGG classifies Cooperative as a mechanic and Family/Strategy/Party as subdomains (ranks).
    mechanics = {
        el.attrib.get("value", "").strip()
        for el in item.findall("link[@type='boardgamemechanic']")
        if el.attrib.get("value")
    }
    if "Cooperative Game" in mechanics and not any("cooperative" in c.lower() for c in categories):
        categories.append("Cooperative")

    rank_names = {
        el.attrib.get("name", "").strip()
        for el in item.findall("statistics/ratings/ranks/rank")
        if el.attrib.get("name")
    }
    if "familygames" in rank_names and not any("family" in c.lower() for c in categories):
        categories.append("Family")
    if "strategygames" in rank_names and not any("strategy" in c.lower() for c in categories):
        categories.append("Strategy")
    if "partygames" in rank_names and not any("party" in c.lower() for c in categories):
        categories.append("Party")

    category = ", ".join(categories)

    avg_el = item.find("statistics/ratings/average")
    weight_el = item.find("statistics/ratings/averageweight")
    bgg_rating: float | None = None
    bgg_weight: float | None = None
    if avg_el is not None:
        try:
            val = float(avg_el.attrib.get("value", "0"))
            if val > 0:
                bgg_rating = round(val, 1)
        except ValueError:
            pass
    if weight_el is not None:
        try:
            val = float(weight_el.attrib.get("value", "0"))
            if val > 0:
                bgg_weight = round(val, 2)
        except ValueError:
            pass

    return {
        "bgg_id": bgg_id,
        "name": name,
        "year_published": year_published,
        "category": category,
        "players": players,
        "playtime": playtime,
        "image_url": image_url,
        "description": description,
        "bgg_url": f"https://boardgamegeek.com/boardgame/{bgg_id}",
        "bgg_rating": bgg_rating,
        "bgg_weight": bgg_weight,
    }


def _fetch_bgg_xml(url: str, params: dict[str, str], token: str) -> str:
    try:
        resp = httpx.get(url, params=params, headers=_bgg_headers(token), timeout=15.0)
    except httpx.RequestError as exc:
        raise HTTPException(
            status_code=502, detail=f"Không thể kết nối tới BoardGameGeek: {exc}"
        ) from exc

    if resp.status_code == 401:
        raise HTTPException(
            status_code=401,
            detail="BoardGameGeek API Token không hợp lệ hoặc đã hết hạn. Vui lòng kiểm tra lại trong Tab Cài đặt.",
        )
    if resp.status_code == 429:
        raise HTTPException(
            status_code=429,
            detail="BoardGameGeek đang giới hạn tốc độ truy vấn, vui lòng đợi vài giây rồi thử lại.",
        )
    if resp.status_code >= 400:
        raise HTTPException(
            status_code=502,
            detail=f"BoardGameGeek trả về lỗi HTTP {resp.status_code}.",
        )
    return resp.text


@router.get("/search")
def search_bgg_games(q: str = Query(..., min_length=1)) -> dict:
    token = _get_bgg_token()
    xml_text = _fetch_bgg_xml(
        f"{BGG_API_BASE}/search",
        {"query": q.strip(), "type": "boardgame"},
        token,
    )
    items = parse_bgg_search_xml(xml_text, query=q)
    return {"items": items}


def _split_text_chunks(text: str, max_len: int = 450) -> list[str]:
    if len(text) <= max_len:
        return [text]
    chunks: list[str] = []
    current = ""
    for part in re.split(r"(?<=[.!?\n])\s+", text):
        if not part:
            continue
        if len(current) + len(part) + 1 <= max_len:
            current = f"{current} {part}".strip() if current else part
        else:
            if current:
                chunks.append(current)
            if len(part) <= max_len:
                current = part
            else:
                for i in range(0, len(part), max_len):
                    chunks.append(part[i : i + max_len])
                current = ""
    if current:
        chunks.append(current)
    return chunks or [text[:max_len]]


def _translate_description_to_vi(text: str) -> str:
    """Translate an English BGG description to Vietnamese, falling back to the original on error."""
    if not text:
        return ""
    try:
        resp = httpx.get(
            "https://translate.googleapis.com/translate_a/single",
            params={"client": "gtx", "sl": "en", "tl": "vi", "dt": "t", "q": text},
            timeout=6.0,
        )
        if resp.status_code == 200:
            parts = resp.json()[0]
            translated = "".join(p[0] for p in parts if p and p[0]).strip()
            if translated:
                return translated
    except Exception:
        pass

    # Fallback for datacenter IPs where Google Translate returns 429
    try:
        translated_chunks: list[str] = []
        with httpx.Client(timeout=8.0) as client:
            for chunk in _split_text_chunks(text, max_len=450):
                resp = client.get(
                    "https://api.mymemory.translated.net/get",
                    params={"q": chunk, "langpair": "en|vi"},
                )
                resp.raise_for_status()
                t = (resp.json().get("responseData") or {}).get("translatedText") or ""
                if not t.strip() or "QUERY LENGTH LIMIT EXCEEDED" in t.upper():
                    return text
                translated_chunks.append(t.strip())
        joined = " ".join(translated_chunks).strip()
        return joined or text
    except Exception:
        return text


@router.get("/thing/{bgg_id}")
def get_bgg_game_detail(bgg_id: int) -> dict:
    token = _get_bgg_token()
    xml_text = _fetch_bgg_xml(
        f"{BGG_API_BASE}/thing",
        {"id": str(bgg_id), "stats": "1"},
        token,
    )
    detail = parse_bgg_thing_xml(xml_text)
    if detail.get("description"):
        detail["description"] = _translate_description_to_vi(detail["description"])
    return detail
