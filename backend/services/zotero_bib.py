"""Minimal BibLaTeX reading for the two-way Zotero sync: parse entries, compare them, map them to Zotero item fields."""
from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from typing import Any

TYPES = {"article": "journalArticle", "book": "book", "mvbook": "book", "inbook": "bookSection", "incollection": "bookSection",
         "bookinbook": "bookSection", "inproceedings": "conferencePaper", "conference": "conferencePaper", "thesis": "thesis",
         "phdthesis": "thesis", "mastersthesis": "thesis", "report": "report", "techreport": "report", "online": "webpage",
         "www": "webpage", "patent": "patent", "unpublished": "manuscript", "misc": "document"}
# BibLaTeX field -> Zotero fields to try in order (the first one the item type knows wins)
FIELDS = {"title": ("title",), "shorttitle": ("shortTitle",), "abstract": ("abstractNote",), "date": ("date",), "year": ("date",),
          "doi": ("DOI",), "url": ("url",), "urldate": ("accessDate",), "isbn": ("ISBN",), "issn": ("ISSN",), "volume": ("volume",),
          "number": ("issue", "reportNumber", "patentNumber", "number"), "pages": ("pages",), "edition": ("edition",),
          "publisher": ("publisher",), "location": ("place",), "address": ("place",), "journaltitle": ("publicationTitle",),
          "journal": ("publicationTitle",), "booktitle": ("bookTitle", "proceedingsTitle"), "series": ("series",),
          "institution": ("institution", "university"), "school": ("university",), "language": ("language",), "langid": ("language",)}
CREATORS = ("author", "editor", "translator")
_SKIP = ("comment", "string", "preamble")
_BARE = re.compile(r"\d+|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec", re.IGNORECASE)
_ACCENT = {'"': "\u0308", "'": "\u0301", "`": "\u0300", "^": "\u0302", "~": "\u0303", "=": "\u0304", ".": "\u0307",
           "c": "\u0327", "v": "\u030c", "u": "\u0306", "H": "\u030b", "r": "\u030a"}
_ACCENT_RE = re.compile(r"\\([\"'`^~=.]|[cvuHr](?=[\s{]))\s*\{?\s*([A-Za-z])\s*\}?")
_SPECIAL = {r"\ss": "ß", r"\o": "ø", r"\O": "Ø", r"\aa": "å", r"\AA": "Å", r"\ae": "æ", r"\AE": "Æ", r"\l": "ł", r"\L": "Ł",
            r"\textbackslash": "\\", r"\&": "&", r"\%": "%", r"\$": "$", r"\#": "#", r"\_": "_", r"\{": "\x00", r"\}": "\x01"}
_SPECIAL_RE = re.compile("|".join(re.escape(k) + (r"(?![A-Za-z])" if k[-1].isalpha() else "") for k in sorted(_SPECIAL, key=len, reverse=True)))


def _close(text: str, i: int, opener: str) -> int:
    """Index just past the delimiter matching text[i] (braces nest, quotes end at an unbraced quote)."""
    depth, j = 0, i + 1
    if opener == '"':
        while j < len(text):
            c = text[j]
            if c == "\\":
                j += 2
                continue
            depth += c == "{"
            depth -= c == "}"
            if c == '"' and depth == 0:
                return j + 1
            j += 1
        return -1
    closer = "}" if opener == "{" else ")"
    depth = 1
    while j < len(text) and depth:
        c = text[j]
        if c == "\\":
            j += 2
            continue
        depth += c == opener
        depth -= c == closer
        j += 1
    return -1 if depth else j


def parse(text: str, strict: bool = False) -> list[dict[str, Any]]:
    """Entries as {type, key, fields} with raw field values (outer delimiters removed, '#' parts joined).

    strict: an unclosed entry or value raises ValueError instead of being read up to the end of the text."""
    def close(t: str, at: int, opener: str) -> int:
        end = _close(t, at, opener)
        if end < 0 and strict:
            raise ValueError(t[at - 40 if at > 40 else 0:at + 40].strip())
        return len(t) if end < 0 else end

    out: list[dict[str, Any]] = []
    i = 0
    while (i := text.find("@", i)) >= 0:
        m = re.compile(r"@([A-Za-z]+)\s*([{(])").match(text, i)
        if not m:
            i += 1
            continue
        kind, end = m.group(1).lower(), close(text, m.end() - 1, m.group(2))
        body = text[m.end():end - 1]
        i = end
        if kind == "string" and strict:  # macros are not resolved: a title "jan" could mean a defined text
            raise ValueError("@string macros are not supported")
        if kind in _SKIP:
            continue
        key, _, rest = body.partition(",")
        fields: dict[str, str] = {}
        j = 0
        while (eq := rest.find("=", j)) >= 0:
            name = rest[j:eq].strip().strip(",").strip().lower()
            j, parts = eq + 1, []
            if strict and not rest[j:].lstrip()[:1].strip(",}"):  # "title =" with no value: a slip, not a deliberate clear
                raise ValueError(f"{name} =")
            while True:
                while j < len(rest) and rest[j].isspace():
                    j += 1
                if j >= len(rest):
                    break
                if rest[j] in '{"':
                    k = close(rest, j, rest[j])
                    parts.append(rest[j + 1:k - 1])
                else:
                    k = j
                    while k < len(rest) and rest[k] not in ",#}":
                        k += 1
                    if strict and not _BARE.fullmatch(rest[j:k].strip()):  # only numbers and months: macros and slips are refused
                        raise ValueError(f"{name} = {rest[j:k + 1].strip()[:30]}")
                    parts.append(rest[j:k].strip())
                j = k
                while j < len(rest) and rest[j].isspace():
                    j += 1
                if j < len(rest) and rest[j] == "#":
                    j += 1
                    if strict and not rest[j:].strip():  # "title = {x} #" at the end: a value is missing
                        raise ValueError(f"{name} = … #")
                    continue
                break
            if name:
                if strict and name in fields:  # which of two values is meant is unclear
                    raise ValueError(f"{name} twice")
                fields[name] = "".join(parts)
            if strict and rest[j:].strip() and rest[j] != ",":  # a missing comma would swallow the next field
                raise ValueError(f"{name} = … {rest[j:j + 30].strip()}")
            nxt = rest.find(",", j)
            if nxt < 0:
                break
            j = nxt + 1
        if strict and rest[j:].strip(" \t\r\n,") and "=" not in rest[j:]:  # "date" without "= value" at the end
            raise ValueError(rest[j:].strip()[:30])
        out.append({"type": kind, "key": key.strip(), "fields": fields})
    return out


def decode(value: str) -> str:
    """Plain text of a BibLaTeX value: LaTeX accents and escapes resolved, protective braces dropped."""
    s = _SPECIAL_RE.sub(lambda m: _SPECIAL[m.group(0)], value)
    s = _ACCENT_RE.sub(lambda m: m.group(2) + _ACCENT[m.group(1)], s)
    s = re.sub(r"\\[A-Za-z]+\s*(?=\{)", "", s)  # formatting commands (\emph{x}) keep only their text
    s = re.sub(r"\\([A-Za-z]+)\s?", r"\1", s)  # logos and the like (\TeX) keep their name
    s = s.replace("{", "").replace("}", "").replace("\x00", "{").replace("\x01", "}").replace("~", "\u00a0")
    return unicodedata.normalize("NFC", re.sub(r"\s+", " ", s).strip())


def _split_top(value: str, sep: str) -> list[str]:
    parts, depth, cur, i = [], 0, "", 0
    while i < len(value):
        c = value[i]
        depth += c == "{"
        depth -= c == "}"
        if depth == 0 and value[i:i + len(sep)].lower() == sep:
            parts.append(cur)
            cur, i = "", i + len(sep)
            continue
        cur += c
        i += 1
    return [p.strip() for p in [*parts, cur] if p.strip()]


def names(value: str, creator_type: str) -> list[dict[str, str]]:
    out = []
    for raw in _split_top(" ".join(value.split()), " and "):  # "and" between line breaks separates people too
        if raw.startswith("{") and raw.endswith("}") and _close(raw, 0, "{") == len(raw):
            out.append({"creatorType": creator_type, "name": decode(raw)})
            continue
        parts = _split_top(raw, ",")
        if len(parts) > 1:
            out.append({"creatorType": creator_type, "lastName": decode(parts[0]), "firstName": decode(parts[-1])})
        else:
            words = decode(raw).rsplit(" ", 1)
            out.append({"creatorType": creator_type, "lastName": words[-1], "firstName": words[0] if len(words) > 1 else ""})
    return out


def plain(entry: dict[str, Any]) -> dict[str, str]:
    return {k: decode(v) for k, v in entry["fields"].items()}


def raw(entry: dict[str, Any]) -> dict[str, str]:
    """Field values as written, spacing aside: {Doe, Jane} and {{Doe, Jane}} are different people."""
    return {k: " ".join(v.split()) for k, v in entry["fields"].items()}


def digest(entry: dict[str, Any]) -> str:
    """Fingerprint of an entry (whitespace and field order do not count)."""
    return hashlib.sha1(json.dumps([entry["type"], entry["key"], sorted(raw(entry).items())]).encode()).hexdigest()[:16]


def to_zotero(entry: dict[str, Any], template: dict[str, Any], changed: set[str] | None = None) -> tuple[dict[str, Any], list[str]]:
    """Zotero fields for an entry (all fields, or only `changed`) and the BibLaTeX fields Zotero has no place for."""
    data: dict[str, Any] = {}
    unknown: list[str] = []
    values = plain(entry)
    for name in sorted(changed if changed is not None else values):
        if name in CREATORS:
            continue
        target = next((z for z in FIELDS.get(name, ()) if z in template), None)
        if target is None:
            unknown.append(name)
        elif name == "year" and "date" in values:
            if not values["date"].startswith(values[name]):  # year and date disagree: no single Zotero date says both
                unknown.append(name)
        else:
            data[target] = values.get(name, "")
    return data, unknown
