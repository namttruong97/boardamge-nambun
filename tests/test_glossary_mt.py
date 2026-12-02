"""Glossary enforcement for the machine-translation providers (Google, local)."""

from __future__ import annotations

from translator.glossary import MT_GLOSSARY, protect_terms, restore_terms
from translator.providers import GoogleTranslatorProvider, LocalTranslatorProvider


def test_protect_and_restore_glossary_terms() -> None:
    mapping: dict[str, str] = {}
    text = protect_terms("Shuffle the deck. Gain 3 VP next to the discard piles.", mapping, ["VP"])
    assert "deck" not in text.lower() and "discard" not in text.lower()
    restored, ok = restore_terms(text, mapping)
    assert ok
    assert restored == "Shuffle the chồng bài. Gain 3 VP next to the chồng bài bỏ."


def test_sentence_start_is_capitalised_and_lone_terms_translate() -> None:
    mapping: dict[str, str] = {}
    restored, ok = restore_terms(protect_terms("Workers return home. Deck", mapping), mapping)
    assert ok and restored == "Nhân công return home. Chồng bài"


def test_ambiguous_everyday_words_are_not_swapped() -> None:
    mapping: dict[str, str] = {}
    text = protect_terms("On the other hand, turn the card and pay the cost.", mapping)
    assert mapping == {} and text.startswith("On the other hand")
    assert len(MT_GLOSSARY) > 30


class _FakeGoogle(GoogleTranslatorProvider):
    """Stands in for Google: 'translates' a few words, keeps or mangles placeholders."""

    def __init__(self, mangle: bool = False) -> None:
        super().__init__(game_name="Takenoko")
        self.mangle = mangle
        self.calls: list[str] = []

    def _call(self, translator, text: str) -> str:  # noqa: ANN001
        self.calls.append(text)
        out = text.replace("Place your", "Đặt").replace("next to the", "cạnh").replace("Draw a", "Vẽ một")
        out = out.replace("card", "thẻ")
        return out.replace("ZQ", "") if self.mangle and "ZQ" in out else out


def test_google_provider_applies_glossary_and_post_fixes() -> None:
    p = _FakeGoogle()
    out = p.translate_batch(["Place your workers next to the deck.", "Draw a card.", "Takenoko", "Tiles"])
    assert out[0] == "Đặt nhân công cạnh chồng bài."
    assert out[1] == "Rút một thẻ."  # POST_FIXES: "Vẽ một thẻ" -> "Rút một thẻ", capital kept
    assert out[2] == "Takenoko"  # game title kept verbatim
    assert out[3] == "Mảnh ghép"  # lone glossary term, no Google call needed


def test_google_provider_falls_back_when_placeholders_are_mangled() -> None:
    p = _FakeGoogle(mangle=True)
    out = p.translate_batch(["Place your workers next to the deck."])
    # placeholders lost -> the original sentence is retranslated plainly instead of losing words
    assert "ZQ" not in out[0] and "workers" in out[0]
    assert p.calls[-1] == "Place your workers next to the deck."


def test_local_provider_protects_keep_terms_and_glossary() -> None:
    p = LocalTranslatorProvider(game_name="Takenoko")
    prot, mapping = p._protect("Takenoko: gain 2 VP and a tile")
    assert "Takenoko" not in prot and "tile" not in prot
    assert p._restore(prot, mapping) == "Takenoko: gain 2 VP and a mảnh ghép"
