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
_MONTH = re.compile(r"jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec", re.IGNORECASE)
_FIELD_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_-]*")
_BAD_KEY = re.compile(r"[\s={}\",#]")
_YEAR4 = re.compile(r"\d{4}")
_SYNC_HEADER = re.compile(r"% Synced from Zotero(?: \(.+\))? on \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z")
_ACCENT = {'"': "\u0308", "'": "\u0301", "`": "\u0300", "^": "\u0302", "~": "\u0303", "=": "\u0304", ".": "\u0307",
           "c": "\u0327", "v": "\u030c", "u": "\u0306", "H": "\u030b", "r": "\u030a"}
_ACCENT_RE = re.compile(r"\\([\"'`^~=.]|[cvuHr](?=[\s{]))\s*\{?\s*([A-Za-z])\s*\}?")
_SPECIAL = {r"\ss": "ß", r"\o": "ø", r"\O": "Ø", r"\aa": "å", r"\AA": "Å", r"\ae": "æ", r"\AE": "Æ", r"\l": "ł", r"\L": "Ł",
            r"\textbackslash": "\\", r"\&": "&", r"\%": "%", r"\$": "$", r"\#": "#", r"\_": "_", r"\{": "\x00", r"\}": "\x01"}
_SPECIAL_RE = re.compile("|".join(re.escape(k) + (r"(?![A-Za-z])" if k[-1].isalpha() else "") for k in sorted(_SPECIAL, key=len, reverse=True)))
_LOSSY_SPECIAL = {**_SPECIAL, r"\textbackslash": "\x02", r"\$": "\x03"}
_LOSSY_RE = re.compile(r"\\[A-Za-z]+|\\[^A-Za-z\s]|\\$|\$|[{}]")


def _close(text: str, i: int, opener: str) -> int:
    """Index just past the delimiter matching text[i] (braces nest, quotes/parens end at brace depth 0)."""
    depth, j = 0, i + 1
    if opener == '"':
        while j < len(text):
            c = text[j]
            if c == "\\":
                j += 2
                continue
            if c == "{":
                depth += 1
            elif c == "}":
                depth -= 1
                if depth < 0:
                    return -1
            elif c == '"' and depth == 0:
                return j + 1
            j += 1
        return -1
    depth, bdepth, in_quote = 1, 0, False
    while j < len(text) and depth:
        c = text[j]
        if c == "\\":
            j += 2
            continue
        if opener == "(":
            if c == "{":
                bdepth += 1
            elif c == "}":
                bdepth -= 1
                if bdepth < 0:
                    return -1
            elif c == '"' and bdepth == 0:
                in_quote = not in_quote
            elif bdepth == 0 and not in_quote:
                depth += c == "("
                depth -= c == ")"
        else:
            depth += c == "{"
            depth -= c == "}"
        j += 1
    return -1 if depth or bdepth or in_quote else j


def parse(text: str, strict: bool = False, *, allow_macros: bool = False,
          macro_keys: set[str] | None = None) -> list[dict[str, Any]]:
    """Entries as {type, key, fields} with raw field values (outer delimiters removed, '#' parts joined).

    strict: an unclosed entry, stray text or malformed field raises ValueError instead of being skipped.
    allow_macros: with strict, still permit @string definitions and bare macro identifiers (for unlinked .bib files).
    macro_keys: if given, collects citation keys whose entries use any bare non-numeric macro token."""
    def close(t: str, at: int, opener: str) -> int:
        end = _close(t, at, opener)
        if end < 0 and strict:
            raise ValueError(t[at - 40 if at > 40 else 0:at + 40].strip())
        return len(t) if end < 0 else end

    out: list[dict[str, Any]] = []
    entry_re = re.compile(r"@([A-Za-z]+)\s*([{(])")
    i, n, saw_header = 0, len(text), False

    def _read_value(src: str, pos: int, name: str) -> tuple[str, int, bool]:
        if strict and not src[pos:].lstrip()[:1].strip(",}"):  # "title =" with no value: a slip, not a deliberate clear
            raise ValueError(f"{name} =")
        parts: list[str] = []
        used_macro = False
        while True:
            while pos < len(src) and src[pos].isspace():
                pos += 1
            if pos >= len(src):
                break
            if src[pos] in '{"':
                k = close(src, pos, src[pos])
                parts.append(src[pos + 1:k - 1])
            else:
                k = pos
                while k < len(src) and src[k] not in ",#}":
                    k += 1
                bare = src[pos:k].strip()
                valid_bare = bool(bare.isdigit() or (name == "month" and _MONTH.fullmatch(bare)) or (allow_macros and _FIELD_NAME.fullmatch(bare)))
                if strict and not valid_bare:
                    raise ValueError(f"{name} = {src[pos:k + 1].strip()[:30]}")
                if bare and not bare.isdigit():
                    used_macro = True
                parts.append(bare)
            pos = k
            while pos < len(src) and src[pos].isspace():
                pos += 1
            if pos < len(src) and src[pos] == "#":
                pos += 1
                if strict and not src[pos:].strip():  # "title = {x} #" at the end: a value is missing
                    raise ValueError(f"{name} = … #")
                continue
            break
        return "".join(parts), pos, used_macro

    while i < n:
        while i < n and text[i].isspace():
            i += 1
        if i >= n:
            break
        if text[i] == "%":  # full-line comment: in two-way push, only the generated Zotero sync header is allowed
            nl = text.find("\n", i)
            line = (text[i:] if nl < 0 else text[i:nl]).rstrip("\r")
            if strict and not allow_macros:
                if saw_header or out or not _SYNC_HEADER.fullmatch(line):
                    raise ValueError("comments cannot be synced to Zotero")
                saw_header = True
            i = n if nl < 0 else nl + 1
            continue
        m = entry_re.match(text, i)
        if not m:
            if strict:
                raise ValueError(text[i:i + 40].strip())
            nxt = text.find("@", i + 1)
            nl = text.find("\n", i + 1)
            candidates = [p for p in (nxt, nl + 1 if nl >= 0 else -1) if p > i]
            i = min(candidates) if candidates else n
            continue
        kind, end = m.group(1).lower(), close(text, m.end() - 1, m.group(2))
        body = text[m.end():end - 1]
        i = end
        if kind in _SKIP:
            if strict and not allow_macros:  # @string/@preamble/@comment would be wiped on pull in two-way sync
                raise ValueError(f"@{kind} is not supported in two-way sync")
            if kind == "string" and strict:
                eq = body.find("=")
                sname = body[:eq].strip().lower() if eq >= 0 else ""
                if eq < 0 or not _FIELD_NAME.fullmatch(sname):
                    raise ValueError(f"@string{{{body.strip()[:30]}}}")
                _, pos, _ = _read_value(body, eq + 1, sname)
                if body[pos:].strip():
                    raise ValueError(f"@string{{{body.strip()[:30]}}}")
            continue
        key, _, rest = body.partition(",")
        key = key.strip()
        if strict and (not key or _BAD_KEY.search(key)):
            raise ValueError((key or f"@{kind}{{")[:30])
        fields: dict[str, str] = {}
        j, entry_macro = 0, False
        while (eq := rest.find("=", j)) >= 0:
            raw_name = rest[j:eq].strip()
            name = (raw_name if strict else raw_name.strip(",").strip()).lower()
            if strict and not _FIELD_NAME.fullmatch(name):
                raise ValueError((name or "=")[:30])
            val, j, used_macro = _read_value(rest, eq + 1, name)
            entry_macro = entry_macro or used_macro
            if name:
                if strict and name in fields:  # which of two values is meant is unclear
                    raise ValueError(f"{name} twice")
                fields[name] = val
            if strict and rest[j:].strip() and rest[j] != ",":  # a missing comma would swallow the next field
                raise ValueError(f"{name} = … {rest[j:j + 30].strip()}")
            nxt = rest.find(",", j)
            if nxt < 0:
                j = len(rest)
                break
            j = nxt + 1
        if strict and rest[j:].strip():  # trailing text, extra comma, or "date" without "= value"
            raise ValueError(rest[j:].strip()[:30])
        if entry_macro and macro_keys is not None and key:
            macro_keys.add(key)
        out.append({"type": kind, "key": key, "fields": fields})
    return out


def decode(value: str) -> str:
    """Plain text of a BibLaTeX value: LaTeX accents and escapes resolved, protective braces dropped."""
    s = _SPECIAL_RE.sub(lambda m: _SPECIAL[m.group(0)], value)
    s = _ACCENT_RE.sub(lambda m: m.group(2) + _ACCENT[m.group(1)], s)
    s = re.sub(r"\\[A-Za-z]+\s*(?=\{)", "", s)  # formatting commands (\emph{x}) keep only their text
    s = re.sub(r"\\([A-Za-z]+)\s?", r"\1", s)  # logos and the like (\TeX) keep their name
    s = s.replace("{", "").replace("}", "").replace("\x00", "{").replace("\x01", "}").replace("~", "\u00a0")
    return unicodedata.normalize("NFC", re.sub(r"[ \t\r\n]+", " ", s).strip())


def lossy(value: str, *, creator: bool = False) -> bool:
    """True when pushing `value` to Zotero plain text would silently drop LaTeX commands, math, or protective braces."""
    def _part_lossy(part: str) -> bool:
        s = _SPECIAL_RE.sub(lambda m: _LOSSY_SPECIAL[m.group(0)], part)
        s = _ACCENT_RE.sub(lambda m: m.group(2) + _ACCENT[m.group(1)], s)
        return bool(_LOSSY_RE.search(s))

    if not creator:
        return _part_lossy(value)
    for raw_part in _split_top(" ".join(value.split()), " and "):
        if raw_part.lower() == "others":  # BibLaTeX truncated author list ("et al.") has no Zotero creator equivalent
            return True
        inner = raw_part[1:-1] if (raw_part.startswith("{") and raw_part.endswith("}") and _close(raw_part, 0, "{") == len(raw_part)) else raw_part
        if _part_lossy(inner):
            return True
    return False


def _split_top(value: str, sep: str) -> list[str]:
    parts, depth, cur, i = [], 0, "", 0
    while i < len(value):
        c = value[i]
        if c == "\\" and i + 1 < len(value):
            cur += value[i:i + 2]
            i += 2
            continue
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
            last = decode(parts[0]) if len(parts) == 2 else ", ".join(decode(p) for p in parts[:-1])
            out.append({"creatorType": creator_type, "lastName": last, "firstName": decode(parts[-1])})
        else:
            words = decode(raw).split()
            # In BibTeX's First von Last form, lowercase particles belong to the family name.
            family = next((i for i, word in enumerate(words[:-1]) if word[0].islower()), max(0, len(words) - 1))
            out.append({"creatorType": creator_type, "lastName": " ".join(words[family:]), "firstName": " ".join(words[:family])})
    return out


def plain(entry: dict[str, Any]) -> dict[str, str]:
    return {k: decode(v) for k, v in entry["fields"].items()}


def raw(entry: dict[str, Any]) -> dict[str, str]:
    """Field values as written, spacing aside: {Doe, Jane} and {{Doe, Jane}} are different people."""
    return {k: " ".join(v.split()) for k, v in entry["fields"].items()}


def digest(entry: dict[str, Any]) -> str:
    """Fingerprint of an entry (whitespace and field order do not count)."""
    return hashlib.sha1(json.dumps([entry["type"], entry["key"], sorted(raw(entry).items())]).encode()).hexdigest()[:16]


def to_zotero(entry: dict[str, Any], template: dict[str, Any], changed: set[str] | None = None, *,
              use_raw: bool = False) -> tuple[dict[str, Any], list[str]]:
    """Zotero fields for an entry (all fields, or only `changed`) and the BibLaTeX fields Zotero has no place for.

    use_raw: map raw written values by Zotero target field (allows alias/year-date equivalence without dropping braces/LaTeX)."""
    data: dict[str, Any] = {}
    unknown: list[str] = []
    values = raw(entry) if use_raw else plain(entry)
    for name in sorted(changed if changed is not None else values):
        if name in CREATORS:
            continue
        target = next((z for z in FIELDS.get(name, ()) if z in template), None)
        if target is None:
            unknown.append(name)
        elif name == "year" and "date" in values:
            val = values[name]
            if not (_YEAR4.fullmatch(val) and re.match(rf"^{val}(?:\D|$)", values["date"])):  # year and date disagree: no single Zotero date says both
                unknown.append(name)
        elif target in data and data[target] != values.get(name, ""):  # two aliases (e.g. journal + journaltitle) disagree
            unknown.append(name)
        else:
            data[target] = values.get(name, "")
    return data, unknown
