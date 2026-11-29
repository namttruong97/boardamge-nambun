"""Translation providers with batching, caching, and error handling."""

from __future__ import annotations

import json
import re
from abc import ABC, abstractmethod
from typing import Sequence

import httpx
from deep_translator import GoogleTranslator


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

    @abstractmethod
    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        """Translate uncached texts."""


class GoogleTranslatorProvider(TranslatorProvider):
    """Free Google Translate provider via deep-translator."""

    _SEP = "\n<<<SEP_9F2A>>>\n"

    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        translator = GoogleTranslator(source=source_lang, target=target_lang)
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

    def _translate_chunk(self, translator: GoogleTranslator, chunk: list[str]) -> list[str]:
        if len(chunk) == 1:
            return [translator.translate(chunk[0]) or chunk[0]]

        joined = self._SEP.join(chunk)
        try:
            translated = translator.translate(joined) or ""
            parts = [p.strip() for p in re.split(r"\s*<<<\s*SEP_9F2A\s*>>>\s*", translated)]
            if len(parts) == len(chunk):
                return parts
        except Exception:
            pass

        # Fallback: translate individually if separator was altered
        out: list[str] = []
        for item in chunk:
            try:
                out.append(translator.translate(item) or item)
            except Exception as exc:
                raise TranslationError(f"Google Translate failed: {exc}") from exc
        return out


class GeminiTranslatorProvider(TranslatorProvider):
    """Google Gemini API provider for high-quality context-aware translation."""

    def __init__(self, api_key: str, model: str = "gemini-2.5-flash") -> None:
        super().__init__()
        if not api_key or not api_key.strip():
            raise TranslationError("Gemini API key is required.")
        self.api_key = api_key.strip()
        self.model = model or "gemini-2.5-flash"

    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        results: list[str] = []
        batch_size = 25
        for i in range(0, len(texts), batch_size):
            batch = texts[i : i + batch_size]
            results.extend(self._translate_json_batch(batch, source_lang, target_lang))
        return results

    def _translate_json_batch(
        self,
        batch: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{self.model}:generateContent?key={self.api_key}"
        )
        prompt = (
            f"Translate the following JSON array of {source_lang} strings into natural, "
            f"accurate {target_lang} (Vietnamese). Keep numbers, URLs, emails, and proper "
            f"brand names intact. Preserve conciseness so text fits original PDF boxes. "
            f"Return ONLY a JSON array of strings with the exact same length ({len(batch)}).\n\n"
            f"{json.dumps(batch, ensure_ascii=False)}"
        )
        payload = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": 0.2,
                "responseMimeType": "application/json",
            },
        }
        try:
            with httpx.Client(timeout=60.0) as client:
                resp = client.post(url, json=payload)
                resp.raise_for_status()
                data = resp.json()
            raw_text = data["candidates"][0]["content"]["parts"][0]["text"]
            parsed = json.loads(raw_text)
            if isinstance(parsed, list) and len(parsed) == len(batch):
                return [str(x) for x in parsed]
            raise TranslationError("Gemini returned mismatched array length.")
        except Exception as exc:
            raise TranslationError(f"Gemini API error: {exc}") from exc


class OpenAITranslatorProvider(TranslatorProvider):
    """OpenAI Chat Completions provider."""

    def __init__(self, api_key: str, model: str = "gpt-4o-mini") -> None:
        super().__init__()
        if not api_key or not api_key.strip():
            raise TranslationError("OpenAI API key is required.")
        self.api_key = api_key.strip()
        self.model = model or "gpt-4o-mini"

    def _translate_uncached(
        self,
        texts: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        results: list[str] = []
        batch_size = 25
        for i in range(0, len(texts), batch_size):
            batch = texts[i : i + batch_size]
            results.extend(self._translate_json_batch(batch, source_lang, target_lang))
        return results

    def _translate_json_batch(
        self,
        batch: list[str],
        source_lang: str,
        target_lang: str,
    ) -> list[str]:
        url = "https://api.openai.com/v1/chat/completions"
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }
        payload = {
            "model": self.model,
            "temperature": 0.2,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "system",
                    "content": (
                        f"You are a professional {source_lang}-to-{target_lang} translator. "
                        "Translate each string in the input 'items' array into natural, concise "
                        "Vietnamese suitable for fitting into original PDF layout boxes. "
                        "Return JSON: {\"translations\": [...] } with exact same length."
                    ),
                },
                {
                    "role": "user",
                    "content": json.dumps({"items": batch}, ensure_ascii=False),
                },
            ],
        }
        try:
            with httpx.Client(timeout=60.0) as client:
                resp = client.post(url, headers=headers, json=payload)
                resp.raise_for_status()
                data = resp.json()
            content = data["choices"][0]["message"]["content"]
            parsed = json.loads(content)
            translations = parsed.get("translations", [])
            if isinstance(translations, list) and len(translations) == len(batch):
                return [str(x) for x in translations]
            raise TranslationError("OpenAI returned mismatched array length.")
        except Exception as exc:
            raise TranslationError(f"OpenAI API error: {exc}") from exc


def create_provider(
    provider_name: str,
    api_key: str | None = None,
    model: str | None = None,
) -> TranslatorProvider:
    """Factory for translation providers."""
    name = (provider_name or "google").strip().lower()
    if name == "google":
        return GoogleTranslatorProvider()
    if name == "gemini":
        return GeminiTranslatorProvider(api_key=api_key or "", model=model or "gemini-2.5-flash")
    if name == "openai":
        return OpenAITranslatorProvider(api_key=api_key or "", model=model or "gpt-4o-mini")
    raise TranslationError(f"Unsupported translation provider: {provider_name}")
