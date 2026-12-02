"""Translation providers with batching, caching, and error handling."""

from __future__ import annotations

import json
import os
import re
import time
from abc import ABC, abstractmethod
from typing import Sequence

import httpx
from deep_translator import GoogleTranslator

from translator.glossary import (
    BASE_GLOSSARY,
    KEEP_TERMS,
    PLACEHOLDER_RE,
    apply_post_fixes,
    format_glossary,
    protect_terms,
    restore_terms,
)


class TranslationError(Exception):
    """Raised when a translation provider fails."""


class TranslatorProvider(ABC):
    """Base class for text translation providers."""

    def __init__(self) -> None:
        self._cache: dict[tuple[str, str, str], str] = {}

    def translate_batch(
        self,
        texts: Sequence[str],
        source_lang: str = "en",
        target_lang: str = "vi",
    ) -> list[str]:
        """Translate a sequence of texts, using an in-memory cache for duplicates."""
        if not texts:
            return []

        results: list[str | None] = [None] * len(texts)
        uncached_indices: list[int] = []
        uncached_texts: list[str] = []

        for idx, text in enumerate(texts):
            key = (source_lang, target_lang, text)
            if key in self._cache:
                results[idx] = self._cache[key]
            elif not text.strip():
                results[idx] = text
            else:
                uncached_indices.append(idx)
                uncached_texts.append(text)

        if uncached_texts:
            translated = self._translate_uncached(uncached_texts, source_lang, target_lang)
            for idx, src_text, dst_text in zip(uncached_indices, uncached_texts, translated):
                self._cache[(source_lang, target_lang, src_text)] = dst_text
                results[idx] = dst_text

        return [r if r is not None else "" for r in results]

    def prepare(self, all_texts: Sequence[str]) -> None:
        """Optional hook called once with every text of the document before translating."""

    @abstractmethod
    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        """Translate uncached texts."""


class GoogleTranslatorProvider(TranslatorProvider):
    """Free Google Translate provider via deep-translator.

    The boardgame glossary is enforced with placeholders (see translator.glossary.protect_terms):
    glossary nouns are hidden from Google and replaced by the approved Vietnamese wording after.
    """

    _SEP = "\n<<<SEP_9F2A>>>\n"

    def __init__(self, game_name: str = "") -> None:
        super().__init__()
        self.game_name = game_name.strip()

    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        translator = GoogleTranslator(source=source_lang, target=target_lang)
        mappings: list[dict[str, str]] = [{} for _ in texts]
        protected = [
            protect_terms(t, m, [self.game_name], use_glossary=target_lang.startswith("vi"))
            for t, m in zip(texts, mappings)
        ]
        raw = self._translate_texts(translator, protected)
        out: list[str] = []
        for original, prot, vi, mapping in zip(texts, protected, raw, mappings):
            if PLACEHOLDER_RE.fullmatch(prot.strip()):
                vi = prot  # nothing left to translate (e.g. a lone glossary term or the game title)
            restored, ok = restore_terms(vi, mapping)
            if not ok:  # Google mangled a placeholder: retranslate this text without them
                restored = self._call(translator, original)
            out.append(apply_post_fixes(restored) if target_lang.startswith("vi") else restored)
        return out

    def _translate_texts(self, translator: GoogleTranslator, texts: list[str]) -> list[str]:
        results: list[str] = []

        # Batch into chunks under ~3800 chars to respect Google Translate limits
        chunk: list[str] = []
        chunk_len = 0
        for text in texts:
            if chunk and chunk_len + len(text) + len(self._SEP) > 3800:
                results.extend(self._translate_chunk(translator, chunk))
                chunk = []
                chunk_len = 0
            chunk.append(text)
            chunk_len += len(text) + len(self._SEP)

        if chunk:
            results.extend(self._translate_chunk(translator, chunk))

        return results

    _MIN_INTERVAL = 0.35  # seconds between requests (< 5 req/s limit)
    _MAX_RETRIES = 5

    def _call(self, translator: GoogleTranslator, text: str) -> str:
        """Rate-limited translate call with exponential backoff on throttling."""
        last_exc: Exception | None = None
        for attempt in range(self._MAX_RETRIES):
            wait = self._MIN_INTERVAL - (time.monotonic() - getattr(self, "_last_call", 0.0))
            if wait > 0:
                time.sleep(wait)
            self._last_call = time.monotonic()
            try:
                return translator.translate(text) or text
            except Exception as exc:  # noqa: BLE001
                last_exc = exc
                time.sleep(min(2 ** attempt, 20))
        raise TranslationError(f"Google Translate failed: {last_exc}") from last_exc

    def _translate_chunk(self, translator: GoogleTranslator, chunk: list[str]) -> list[str]:
        if len(chunk) == 1:
            return [self._call(translator, chunk[0])]

        joined = self._SEP.join(chunk)
        try:
            translated = self._call(translator, joined)
            parts = [p.strip() for p in re.split(r"\s*<<<\s*SEP_9F2A\s*>>>\s*", translated)]
            if len(parts) == len(chunk):
                return parts
        except TranslationError:
            raise
        except Exception:
            pass

        # Fallback: translate individually if separator was altered
        return [self._call(translator, item) for item in chunk]


class LLMTranslatorProvider(TranslatorProvider):
    """Shared boardgame-aware pipeline for LLM providers (Gemini, Claude, OpenAI).

    Provides: glossary-driven system prompt, a document-wide terminology pass
    (``prepare``), page-context batching, JSON validation and split-on-mismatch retries.
    Subclasses only implement ``_post`` (one HTTP call returning the model's text).
    """

    BATCH_CHARS = 6000
    MAX_RETRIES = 5
    RETRY_STATUS = (429, 500, 502, 503, 504, 529)
    name = "LLM"

    def __init__(self, api_key: str, model: str, game_name: str = "") -> None:
        super().__init__()
        if not api_key or not api_key.strip():
            raise TranslationError(f"{self.name} API key is required.")
        self.api_key = api_key.strip()
        self.model = model
        self.game_name = game_name.strip()
        self.doc_terms: dict[str, str] = {}

    # -- provider-specific --------------------------------------------
    @abstractmethod
    def _request(self, system: str, user: str, max_tokens: int) -> httpx.Response:
        """Send one request and return the raw HTTP response."""

    @abstractmethod
    def _extract_text(self, data: dict) -> str:
        """Pull the model's text out of the JSON response body."""

    # -- shared plumbing ----------------------------------------------
    def _ask(self, system: str, user: str, max_tokens: int = 8000) -> str:
        last: Exception | None = None
        for attempt in range(self.MAX_RETRIES):
            try:
                resp = self._request(system, user, max_tokens)
                if resp.status_code in self.RETRY_STATUS:
                    last = TranslationError(f"HTTP {resp.status_code}")
                    time.sleep(min(2 ** attempt, 30))
                    continue
                resp.raise_for_status()
                return self._extract_text(resp.json())
            except httpx.HTTPStatusError as exc:
                body = exc.response.text[:300].replace(self.api_key, "***")
                raise TranslationError(f"{self.name} API error {exc.response.status_code}: {body}") from None
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last = exc
                time.sleep(min(2 ** attempt, 30))
        raise TranslationError(f"{self.name} API error: {last}")

    @staticmethod
    def _parse_json(raw: str):
        raw = raw.strip()
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw)
        start = min((i for i in (raw.find("["), raw.find("{")) if i >= 0), default=-1)
        if start < 0:
            raise ValueError("no JSON found")
        return json.JSONDecoder().raw_decode(raw[start:])[0]

    # -- prompts -------------------------------------------------------
    def _system_prompt(self, source_lang: str, target_lang: str) -> str:
        glossary = {**BASE_GLOSSARY, **self.doc_terms}
        game = f' of the boardgame "{self.game_name}"' if self.game_name else ""
        return (
            f"You are a professional Vietnamese localizer of boardgame rulebooks, translating "
            f"text from a rulebook{game} from {source_lang} to {target_lang} (Vietnamese).\n"
            "Rules:\n"
            "- Write natural Vietnamese in the clear, imperative style used by Vietnamese "
            "boardgame communities. Understand the game context; never translate literally "
            "when the literal meaning is wrong for a boardgame (e.g. 'draw a card' = 'rút một lá bài', "
            "'deck' = 'chồng bài', never 'boong').\n"
            "- Use the glossary strictly and stay consistent: the same term must always get the "
            "same Vietnamese wording. When a glossary entry lists alternatives separated by '/', "
            "choose the one that fits the context.\n"
            "- Keep unchanged: proper nouns, card/tile/faction/location names when they are "
            "printed on components, numbers, symbols, URLs, emails, page references like 'p. 5', "
            "and bracketed icon placeholders.\n"
            "- Fragments such as headings, captions or labels must stay short fragments.\n"
            "- Keep each translation concise: at most ~20% longer than the original, because "
            "it must fit the original PDF layout. Prefer shorter natural wording.\n"
            "- Preserve line breaks in each string where sensible.\n\n"
            f"Glossary (English => Vietnamese):\n{format_glossary(glossary)}"
        )

    def prepare(self, all_texts: Sequence[str]) -> None:
        """Pass 1: extract recurring game-specific terms and fix their Vietnamese wording."""
        sample = []
        total = 0
        for t in dict.fromkeys(x.strip() for x in all_texts if x.strip()):
            if total + len(t) > 60000:
                break
            sample.append(t)
            total += len(t)
        if not sample:
            return
        system = (
            "You prepare a terminology sheet for translating a boardgame rulebook from English "
            "to Vietnamese. Given the rulebook text, list proper nouns and game-specific terms "
            "(component names, factions, actions, phases, keywords) that recur or are important, "
            "and decide ONE consistent Vietnamese rendering for each (or keep the English word if "
            "boardgame communities normally keep it, e.g. proper names). Respect this approved "
            f"glossary:\n{format_glossary(BASE_GLOSSARY)}\n"
            + (f'The game is "{self.game_name}". ' if self.game_name else "")
            + 'Return ONLY a JSON object {"English term": "Vietnamese term"} with at most 80 entries.'
        )
        try:
            parsed = self._parse_json(self._ask(system, "\n".join(sample), max_tokens=4000))
            if isinstance(parsed, dict):
                self.doc_terms = {str(k): str(v) for k, v in parsed.items()}
        except Exception:  # terminology pass is best-effort
            self.doc_terms = {}

    # -- translation ---------------------------------------------------
    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        results: list[str] = []
        batch: list[str] = []
        size = 0
        for t in texts:
            if batch and size + len(t) > self.BATCH_CHARS:
                results.extend(self._translate_batch(batch, source_lang, target_lang))
                batch, size = [], 0
            batch.append(t)
            size += len(t)
        if batch:
            results.extend(self._translate_batch(batch, source_lang, target_lang))
        return results

    def _translate_batch(self, batch: list[str], source_lang: str, target_lang: str) -> list[str]:
        system = self._system_prompt(source_lang, target_lang)
        user = (
            "The strings below are consecutive text blocks from one rulebook page, in reading "
            "order; use neighbouring blocks as context. Translate each one. Return ONLY a JSON "
            f"array of exactly {len(batch)} strings, in the same order.\n\n"
            + json.dumps(batch, ensure_ascii=False)
        )
        for _ in range(3):
            try:
                parsed = self._parse_json(self._ask(system, user))
                if isinstance(parsed, list) and len(parsed) == len(batch):
                    return [str(x) for x in parsed]
            except TranslationError:
                raise
            except Exception:
                pass
        if len(batch) == 1:
            raise TranslationError(f"{self.name} returned an unparsable translation.")
        mid = len(batch) // 2
        return self._translate_batch(batch[:mid], source_lang, target_lang) + self._translate_batch(
            batch[mid:], source_lang, target_lang
        )


class GeminiTranslatorProvider(LLMTranslatorProvider):
    name = "Gemini"
    DEFAULT_MODEL = "gemini-4-hydrogen"

    def __init__(self, api_key: str, model: str = "", game_name: str = "") -> None:
        super().__init__(api_key, model or self.DEFAULT_MODEL, game_name)

    def _request(self, system: str, user: str, max_tokens: int) -> httpx.Response:
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{self.model}:generateContent"
        payload = {
            "systemInstruction": {"parts": [{"text": system}]},
            "contents": [{"role": "user", "parts": [{"text": user}]}],
            "generationConfig": {
                "temperature": 0.2,
                "maxOutputTokens": max_tokens,
                "responseMimeType": "application/json",
            },
        }
        with httpx.Client(timeout=120.0) as client:
            return client.post(url, json=payload, headers={"x-goog-api-key": self.api_key})

    def _extract_text(self, data: dict) -> str:
        parts = data["candidates"][0]["content"]["parts"]
        return "".join(p.get("text", "") for p in parts if not p.get("thought"))


class OpenAITranslatorProvider(LLMTranslatorProvider):
    name = "OpenAI"
    DEFAULT_MODEL = "gpt-6.2-sol"

    def __init__(self, api_key: str, model: str = "", game_name: str = "") -> None:
        super().__init__(api_key, model or self.DEFAULT_MODEL, game_name)

    def _request(self, system: str, user: str, max_tokens: int) -> httpx.Response:
        # GPT-5+ reasoning models reject `max_tokens` and non-default `temperature`;
        # `max_completion_tokens` also covers hidden reasoning tokens, so leave headroom.
        payload = {
            "model": self.model,
            "max_completion_tokens": max_tokens * 2,
            "reasoning_effort": "low",
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
        }
        with httpx.Client(timeout=120.0) as client:
            return client.post(
                "https://api.openai.com/v1/chat/completions",
                json=payload,
                headers={"Authorization": f"Bearer {self.api_key}"},
            )

    def _extract_text(self, data: dict) -> str:
        return data["choices"][0]["message"]["content"]


class ClaudeTranslatorProvider(LLMTranslatorProvider):
    name = "Claude"
    DEFAULT_MODEL = "claude-sonnet-5-5"

    def __init__(self, api_key: str, model: str = "", game_name: str = "") -> None:
        super().__init__(api_key, model or self.DEFAULT_MODEL, game_name)

    def _request(self, system: str, user: str, max_tokens: int) -> httpx.Response:
        payload = {
            "model": self.model,
            "max_tokens": max_tokens,
            "temperature": 0.2,
            "system": system,
            "messages": [{"role": "user", "content": user}],
        }
        headers = {"x-api-key": self.api_key, "anthropic-version": "2023-06-01"}
        with httpx.Client(timeout=120.0) as client:
            return client.post("https://api.anthropic.com/v1/messages", json=payload, headers=headers)

    def _extract_text(self, data: dict) -> str:
        return "".join(b.get("text", "") for b in data["content"] if b.get("type") == "text")


class LocalTranslatorProvider(TranslatorProvider):
    """Offline provider using the VinAI en->vi model (no API cost, no rate limits)."""

    MODEL_ID = "vinai/vinai-translate-en2vi-v2"

    def __init__(self, model: str | None = None, game_name: str = "") -> None:
        super().__init__()
        self.model_id = model or self.MODEL_ID
        self.game_name = game_name.strip()
        self._tok = None
        self._model = None
        self._device = "cpu"

    def _load(self) -> None:
        if self._model is not None:
            return
        try:
            import torch
            from transformers import AutoModelForSeq2SeqLM, AutoTokenizer
        except ImportError as exc:
            raise TranslationError(
                "Local provider needs: pip install torch transformers sentencepiece"
            ) from exc
        self._tok = AutoTokenizer.from_pretrained(self.model_id, src_lang="en_XX")
        self._model = AutoModelForSeq2SeqLM.from_pretrained(self.model_id)
        if torch.cuda.is_available():
            self._device = "cuda"
        elif getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            self._device = "mps"
        self._model.to(self._device).eval()

    def _protect(self, text: str) -> tuple[str, dict[str, str]]:
        """Hide keep-verbatim terms and glossary nouns behind placeholders the MT model keeps intact."""
        mapping: dict[str, str] = {}
        return protect_terms(text, mapping, [*KEEP_TERMS, self.game_name]), mapping

    @staticmethod
    def _restore(text: str, mapping: dict[str, str]) -> str:
        return restore_terms(text, mapping)[0]

    @staticmethod
    def _post_fix(text: str) -> str:
        return apply_post_fixes(text)

    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        import torch

        self._load()
        assert self._tok is not None and self._model is not None
        protected = [self._protect(" ".join(t.split())) for t in texts]
        order = sorted(range(len(texts)), key=lambda i: len(protected[i][0]))
        out: list[str] = [""] * len(texts)
        vi_id = self._tok.convert_tokens_to_ids("vi_VN")
        batch_size = 16
        for start in range(0, len(order), batch_size):
            idx = order[start : start + batch_size]
            enc = self._tok(
                [protected[i][0] for i in idx],
                padding=True,
                truncation=True,
                max_length=256,
                return_tensors="pt",
            ).to(self._device)
            with torch.no_grad():
                gen = self._model.generate(
                    **enc,
                    decoder_start_token_id=vi_id,
                    num_beams=4,
                    max_length=320,
                    early_stopping=True,
                )
            decoded = self._tok.batch_decode(gen, skip_special_tokens=True)
            for i, vi in zip(idx, decoded):
                if PLACEHOLDER_RE.fullmatch(protected[i][0].strip()):
                    # whole string is a protected term: the game title stays, a glossary term becomes Vietnamese
                    out[i] = self._restore(protected[i][0], protected[i][1])
                    continue
                out[i] = self._post_fix(self._restore(vi, protected[i][1]))
        return out


def create_provider(
    provider_name: str,
    api_key: str | None = None,
    model: str | None = None,
    game_name: str = "",
) -> TranslatorProvider:
    """Factory for translation providers."""
    name = (provider_name or "google").strip().lower()
    if name in ("claude", "ai"):
        key = api_key or os.environ.get("ANTHROPIC_API_KEY", "")
        return ClaudeTranslatorProvider(
            api_key=key, model=model or os.environ.get("CLAUDE_MODEL", ""), game_name=game_name
        )
    if name in ("local", "offline"):
        return LocalTranslatorProvider(model=model, game_name=game_name)
    if name == "google":
        return GoogleTranslatorProvider(game_name=game_name)
    if name == "gemini":
        return GeminiTranslatorProvider(
            api_key=api_key or "", model=model or "", game_name=game_name
        )
    if name == "openai":
        return OpenAITranslatorProvider(
            api_key=api_key or "", model=model or "", game_name=game_name
        )
    raise TranslationError(f"Unsupported translation provider: {provider_name}")
