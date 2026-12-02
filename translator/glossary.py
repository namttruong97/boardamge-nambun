"""Boardgame terminology glossary (English -> Vietnamese) used to steer LLM translation.

Terms come from glossary_vi.json (curated list, review status in the source xlsx was
"Chờ duyệt"); edit that file to change wording.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

_GLOSSARY_FILE = Path(__file__).with_name("glossary_vi.json")


def _load_entries() -> list[dict]:
    return json.loads(_GLOSSARY_FILE.read_text(encoding="utf-8"))


# English term(s) -> approved Vietnamese wording (source: glossary_vi.json, 100 curated terms).
BASE_GLOSSARY: dict[str, str] = {e["en"]: e["vi"] for e in _load_entries()}
GLOSSARY_NOTES: dict[str, str] = {e["en"]: e.get("note", "") for e in _load_entries()}


def format_glossary(glossary: dict[str, str]) -> str:
    lines = []
    for en, vi in glossary.items():
        note = GLOSSARY_NOTES.get(en)
        lines.append(f"- {en} => {vi}" + (f"  ({note})" if note else ""))
    return "\n".join(lines)


# --- Offline (local model) helpers -------------------------------------------------
# Words kept verbatim in Vietnamese output (protected from the MT model).
KEEP_TERMS: list[str] = ["VP", "HP", "AP"]

# Regex post-fixes applied to the local model's Vietnamese output: (pattern, replacement).
# Add recurring mistranslations you notice here.
POST_FIXES: list[tuple[str, str]] = [
    (r"(?i)\bvẽ (một )?(thẻ|lá bài|bài)\b", r"rút \1\2"),
    (r"(?i)\b(?:công nhân|nhân viên làm việc|quân thợ)\b", "nhân công"),
    (r"(?i)\bkhông gian hành động\b", "ô hành động"),
    (r"(?i)\bvứt bỏ\b", "bỏ"),
    (r"(?i)\bngười chơi đầu\b(?! tiên)", "người chơi đầu tiên"),
    (r"(?i)^cài đặt$", "Thiết lập ván chơi"),
    (r"(?i)\bxáo (bài|chồng bài|bộ bài)\b", r"xào \1"),
    (r"(?i)\bbộ bài\b", "chồng bài"),
]


# --- Glossary enforcement for machine-translation engines (Google, local model) ---------
# LLM providers get the glossary in their prompt. MT engines can't be instructed, so glossary
# nouns are swapped for opaque placeholders before translating and replaced by the approved
# Vietnamese wording afterwards. Only unambiguous nouns are swapped: everyday words that are
# often verbs or idioms in rulebooks ("hand", "turn", "cost", "die"…) are left to the engine.
MT_EXCLUDE: set[str] = {
    "hand", "turn", "round", "track", "step", "cost", "supply", "limit", "cap", "range", "damage",
    "wound", "health", "pool", "screen", "bonus", "penalty", "phase", "board", "mat", "mini",
    "die", "modifier", "elimination", "requirement", "trading", "negotiation", "setup",
}

PLACEHOLDER_RE = re.compile(r"Z\s*Q\s*(\d+)\s*Z", re.IGNORECASE)


def _en_variants(en: str) -> list[str]:
    """'Victory Points (VP)' -> ['Victory Points']; 'Marker / Cube' -> ['Marker', 'Cube']."""
    out = []
    for part in en.split("/"):
        part = re.sub(r"\([^)]*\)", "", part).strip()
        if part and part.lower() not in MT_EXCLUDE:
            out.append(part)
    return out


def _term_pattern(term: str) -> str:
    """Regex for a term incl. its plural, e.g. 'Discard pile' also matches 'discard piles'."""
    words = re.split(r"[\s-]+", term)
    *head, last = words
    low = last.lower()
    if low.endswith("y") and len(low) > 1 and low[-2] not in "aeiou":
        last_re = re.escape(last[:-1]) + "(?:y|ies)"
    elif low.endswith(("s", "x", "ch", "sh")):
        last_re = re.escape(last) + "(?:es)?"
    else:
        last_re = re.escape(last) + "s?"
    return r"[\s-]+".join([*(re.escape(w) for w in head), last_re])


def _build_mt_glossary() -> list[tuple[re.Pattern, str]]:
    terms: dict[str, str] = {}
    for e in _load_entries():
        if not e.get("pos", "").startswith("Noun") or e.get("pos") == "Noun / Verb":
            continue
        vi = e["vi"].split("/")[0].strip()  # first wording when alternatives are listed
        vi = vi[:1].lower() + vi[1:]  # mid-sentence casing; restore() capitalises at sentence start
        for variant in _en_variants(e["en"]):
            terms.setdefault(variant, vi)
    ordered = sorted(terms.items(), key=lambda kv: len(kv[0]), reverse=True)  # longest match first
    return [(re.compile(rf"(?<![\w-]){_term_pattern(en)}(?![\w-])", re.IGNORECASE), vi) for en, vi in ordered]


MT_GLOSSARY: list[tuple[re.Pattern, str]] = _build_mt_glossary()


def protect_terms(
    text: str,
    mapping: dict[str, str],
    keep_terms: list[str] = (),  # type: ignore[assignment]
    use_glossary: bool = True,
) -> str:
    """Replace keep-verbatim terms, then glossary nouns, with ZQ<n>Z placeholders.

    `mapping` (shared across calls for one text) receives placeholder -> final replacement:
    the original text for keep terms, the approved Vietnamese wording for glossary terms.
    """

    def swap(pattern: re.Pattern, replacement: str | None, s: str) -> str:
        def repl(m: re.Match) -> str:
            key = f"ZQ{len(mapping)}Z"
            mapping[key] = m.group(0) if replacement is None else replacement
            return key

        return pattern.sub(repl, s)

    for term in sorted({t for t in keep_terms if t}, key=len, reverse=True):
        text = swap(re.compile(rf"(?<!\w){re.escape(term)}(?!\w)", re.IGNORECASE), None, text)
    if use_glossary:
        for pattern, vi in MT_GLOSSARY:
            text = swap(pattern, vi, text)
    return text


def restore_terms(text: str, mapping: dict[str, str]) -> tuple[str, bool]:
    """Put replacements back; returns (text, all_placeholders_survived)."""
    seen: set[str] = set()

    def repl(m: re.Match) -> str:
        key = f"ZQ{int(m.group(1))}Z"
        if key not in mapping:
            return m.group(0)
        seen.add(key)
        value = mapping[key]
        before = text[: m.start()].rstrip()
        if not before or before[-1] in ".!?:•\n" or before.endswith(("- ", "–")):
            value = value[:1].upper() + value[1:]  # sentence start
        return value

    restored = PLACEHOLDER_RE.sub(repl, text)
    return restored, seen == set(mapping)


def apply_post_fixes(text: str) -> str:
    """Apply POST_FIXES, keeping a capital letter when the fixed phrase started a sentence."""
    for pattern, repl in POST_FIXES:

        def fix(m: re.Match, repl: str = repl) -> str:
            new = m.expand(repl)
            return new[:1].upper() + new[1:] if m.group(0)[:1].isupper() else new

        text = re.sub(pattern, fix, text)
    return text
