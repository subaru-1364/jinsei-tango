// ==================== 外部公開API連携（書籍検索・書影・辞書） (api.js) ====================
// ※ 規約準拠：すべてAPIキー不要・従量課金なしの無料公開エンドポイントのみ使用

// ==================== ISBN 正規化・変換 ====================

function normalizeIsbnInput(str) {
    if (!str) return "";
    var half = String(str)
        .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF\u00AD]/g, "")
        .replace(/[０-９]/g, function(ch) {
            return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
        })
        .replace(/[Ｘｘ]/g, "X")
        .replace(/[－ー―‐−—]/g, "-");
    half = half.replace(/^\s*ISBN(?:-?(?:10|13))?[:：\s]*/i, "");
    var digitsOnly = half.replace(/[-\s]/g, "").toUpperCase();
    if (/^\d{9}[\dX]$/.test(digitsOnly) || /^\d{13}$/.test(digitsOnly)) {
        return digitsOnly;
    }
    return "";
}

// 10桁ISBN（ISBN-10）を13桁ISBN（ISBN-13）へ変換（openBD照会率向上用）
function toIsbn13(isbn) {
    var clean = normalizeIsbnInput(isbn);
    if (!clean) return "";
    if (clean.length === 13) return clean;
    if (clean.length !== 10) return clean;
    var base = "978" + clean.slice(0, 9);
    var sum = 0;
    for (var i = 0; i < 12; i++) {
        var digit = parseInt(base.charAt(i), 10);
        if (isNaN(digit)) return clean;
        sum += (i % 2 === 0) ? digit : (digit * 3);
    }
    var check = (10 - (sum % 10)) % 10;
    return base + String(check);
}

function extractIsbnsFromText(rawText) {
    var list = [];
    if (!rawText) return list;
    var cleaned = rawText.replace(/\x7b\x7bISBN2?\|/gi, "ISBN ");
    var regex = /(?:ISBN(?:-1[03])?[:：\s]*)?(97[89][-\s0-9]{10,16}|[0-9]{9}[0-9Xx]|4-[-\s0-9]{8,12}[0-9Xx])/g;
    var m;
    while ((m = regex.exec(cleaned)) !== null) {
        var norm = toIsbn13(m[1]) || normalizeIsbnInput(m[1]);
        if (norm && list.indexOf(norm) === -1) {
            list.push(norm);
        }
        if (list.length >= 4) break;
    }
    return list;
}

// ==================== 書影URL抽出ヘルパー ====================

function extractCoverFromOpenBdEntry(entry) {
    if (!entry) return "";
    if (entry.summary && entry.summary.cover) {
        var cov = sanitizeCoverUrl(entry.summary.cover);
        if (cov) return cov;
    }
    try {
        var onix = entry.onix;
        if (onix && onix.CollateralDetail && Array.isArray(onix.CollateralDetail.SupportingResource)) {
            var resList = onix.CollateralDetail.SupportingResource;
            for (var i = 0; i < resList.length; i++) {
                var r = resList[i];
                if (r.ResourceVersion && Array.isArray(r.ResourceVersion)) {
                    for (var j = 0; j < r.ResourceVersion.length; j++) {
                        var rv = r.ResourceVersion[j];
                        if (rv.ResourceLink) {
                            var link = sanitizeCoverUrl(rv.ResourceLink);
                            if (link) return link;
                        }
                    }
                }
            }
        }
    } catch (e) {}
    return "";
}

function extractThumbFromGoogleBooksItems(items) {
    if (!Array.isArray(items)) return "";
    for (var i = 0; i < items.length; i++) {
        var vi = items[i] && items[i].volumeInfo;
        if (vi && vi.imageLinks) {
            var rawThumb = vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail || "";
            if (rawThumb) {
                var safe = sanitizeCoverUrl(rawThumb);
                if (safe) return safe;
            }
        }
    }
    return "";
}

// ==================== 書籍検索・書影取得 API (openBD / Google Books / Wikipedia) ====================

function lookupBookByIsbnApi(isbn) {
    var isbn13 = toIsbn13(isbn) || isbn;
    var openBdQuery = (isbn13 !== isbn) ? (isbn13 + "," + isbn) : isbn13;

    var openBdPromise = fetch("https://api.openbd.jp/v1/get?isbn=" + encodeURIComponent(openBdQuery))
        .then(function(res) { return res.ok ? res.json() : null; })
        .catch(function() { return null; });

    var googleBooksPromise = fetch("https://www.googleapis.com/books/v1/volumes?q=isbn:" + encodeURIComponent(isbn13) + "&maxResults=5")
        .then(function(res) { return res.ok ? res.json() : null; })
        .catch(function() { return null; });

    return Promise.all([openBdPromise, googleBooksPromise]).then(function(results) {
        var openBdArr = results[0];
        var gData = results[1];

        var title = "";
        var author = "";
        var cover = "";

        if (Array.isArray(openBdArr)) {
            for (var i = 0; i < openBdArr.length; i++) {
                if (openBdArr[i]) {
                    var s = openBdArr[i].summary || {};
                    if (!title && s.title) title = s.title;
                    if (!author && s.author) author = s.author;
                    if (!cover) {
                        cover = extractCoverFromOpenBdEntry(openBdArr[i]);
                    }
                }
            }
        }

        if (gData && Array.isArray(gData.items) && gData.items.length > 0) {
            var vi = gData.items[0].volumeInfo || {};
            if (!title && vi.title) title = vi.title;
            if (!author && Array.isArray(vi.authors)) author = vi.authors.join(", ");
            if (!cover) {
                cover = extractThumbFromGoogleBooksItems(gData.items);
            }
        }

        var fallbackQuery = title + (author ? (" " + author) : "");
        var coverFallbackPromise = (!cover && title)
            ? fetch("https://www.googleapis.com/books/v1/volumes?q=" + encodeURIComponent(fallbackQuery) + "&langRestrict=ja&maxResults=10")
                .then(function(r) { return r.ok ? r.json() : null; })
                .then(function(d) {
                    return (d && d.items) ? extractThumbFromGoogleBooksItems(d.items) : "";
                })
                .catch(function() { return ""; })
            : Promise.resolve(cover);

        return coverFallbackPromise.then(function(finalCover) {
            if (finalCover) {
                cover = finalCover;
                bookCoverCache[isbn] = cover;
                bookCoverCache[isbn13] = cover;
            }
            if (title) {
                return { title: title, author: author, cover: cover };
            }
            return null;
        });
    });
}

function searchBookViaWikipediaAndOpenBd(keyword) {
    var searchUrl = "https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=" +
                    encodeURIComponent(keyword) + "&srlimit=5&format=json&origin=*";
    return fetch(searchUrl)
        .then(function(res) { return res.json(); })
        .then(function(sData) {
            var titles = [];
            if (sData && sData.query && Array.isArray(sData.query.search)) {
                sData.query.search.forEach(function(item) {
                    if (item.title && titles.indexOf(item.title) === -1) {
                        titles.push(item.title);
                    }
                });
            }
            if (titles.indexOf(keyword) === -1) {
                titles.unshift(keyword);
            }
            var tParam = titles.slice(0, 5).map(function(t) { return encodeURIComponent(t); }).join("|");
            var revUrl = "https://ja.wikipedia.org/w/api.php?action=query&prop=revisions&rvprop=content&redirects=1&titles=" +
                         tParam + "&format=json&origin=*";
            return fetch(revUrl).then(function(r) { return r.json(); });
        })
        .then(function(revData) {
            var isbns = [];
            var fallbackAuthor = "";
            var fallbackTitle = "";
            if (revData && revData.query && revData.query.pages) {
                var pages = revData.query.pages;
                Object.keys(pages).forEach(function(pid) {
                    var p = pages[pid];
                    if (pid === "-1" || !p.revisions || !p.revisions[0]) return;
                    var rev = p.revisions[0];
                    var wt = rev["*"] || (rev.slots && rev.slots.main && rev.slots.main["*"]) || "";
                    if (!wt) return;
                    if (p.title !== keyword && wt.indexOf(keyword) === -1) return;

                    if (!fallbackTitle) {
                        fallbackTitle = (p.title === keyword) ? p.title : keyword;
                    }

                    var authMatch = wt.match(/\|\s*(?:著者|作者|author)\s*=\s*([^\n|]+)/);
                    if (authMatch && !fallbackAuthor) {
                        fallbackAuthor = cleanWikitextMarkup(authMatch[1]);
                    } else if (!fallbackAuthor && p.title !== keyword) {
                        var isWriterPage = /小説家|作家|文学者|著作家|随筆家/.test(wt.slice(0, 800));
                        if (isWriterPage) {
                            fallbackAuthor = p.title;
                        }
                    }

                    var searchPos = 0;
                    while (searchPos < wt.length && isbns.length < 4) {
                        var kwIdx = wt.indexOf(keyword, searchPos);
                        if (kwIdx === -1) break;
                        var lineWindow = wt.slice(Math.max(0, kwIdx - 80), kwIdx + 600);
                        var found = extractIsbnsFromText(lineWindow);
                        found.forEach(function(code) {
                            if (isbns.indexOf(code) === -1 && isbns.length < 4) {
                                isbns.push(code);
                            }
                        });
                        searchPos = kwIdx + keyword.length;
                    }

                    if (isbns.length === 0 && p.title === keyword) {
                        var pageIsbns = extractIsbnsFromText(wt);
                        pageIsbns.forEach(function(code) {
                            if (isbns.indexOf(code) === -1 && isbns.length < 4) {
                                isbns.push(code);
                            }
                        });
                    }
                });
            }

            if (isbns.length === 0) {
                if (fallbackTitle) {
                    return [{
                        isbn: "",
                        title: fallbackTitle,
                        author: fallbackAuthor,
                        cover: ""
                    }];
                }
                return [];
            }

            var openBdUrl = "https://api.openbd.jp/v1/get?isbn=" + isbns.join(",");
            return fetch(openBdUrl)
                .then(function(r) { return r.json(); })
                .then(function(bdArr) {
                    var out = [];
                    if (Array.isArray(bdArr)) {
                        bdArr.forEach(function(entry, idx) {
                            var code = isbns[idx];
                            if (entry && entry.summary && entry.summary.title) {
                                var s = entry.summary;
                                var cover = extractCoverFromOpenBdEntry(entry);
                                if (cover && (s.isbn || code)) {
                                    bookCoverCache[s.isbn || code] = cover;
                                }
                                out.push({
                                    isbn: s.isbn || code,
                                    title: s.title,
                                    author: s.author || fallbackAuthor,
                                    cover: cover
                                });
                            }
                        });
                    }
                    if (out.length === 0 && isbns[0]) {
                        out.push({
                            isbn: isbns[0],
                            title: fallbackTitle || keyword,
                            author: fallbackAuthor,
                            cover: ""
                        });
                    }
                    return out;
                });
        })
        .catch(function() { return []; });
}

function searchBooksByTitleKeyword(keyword) {
    var kw = (keyword || "").trim();
    if (!kw) return Promise.resolve([]);

    var gbUrl = "https://www.googleapis.com/books/v1/volumes?q=" + encodeURIComponent(kw) + "&langRestrict=ja&maxResults=6";
    var gbPromise = fetch(gbUrl)
        .then(function(res) { return res.ok ? res.json() : null; })
        .then(function(data) {
            var list = [];
            if (data && Array.isArray(data.items)) {
                data.items.forEach(function(item) {
                    var vi = item.volumeInfo || {};
                    if (!vi.title) return;
                    var title = vi.title + (vi.subtitle ? (" " + vi.subtitle) : "");
                    var author = Array.isArray(vi.authors) ? vi.authors.join(", ") : "";
                    var foundIsbn = "";
                    if (Array.isArray(vi.industryIdentifiers)) {
                        vi.industryIdentifiers.forEach(function(idObj) {
                            if (idObj.type === "ISBN_13") {
                                foundIsbn = idObj.identifier;
                            } else if (idObj.type === "ISBN_10" && !foundIsbn) {
                                foundIsbn = idObj.identifier;
                            }
                        });
                    }
                    var thumb = "";
                    if (vi.imageLinks) {
                        thumb = sanitizeCoverUrl(vi.imageLinks.thumbnail || vi.imageLinks.smallThumbnail || "");
                    }
                    if (thumb && foundIsbn) {
                        bookCoverCache[foundIsbn] = thumb;
                    }
                    list.push({
                        isbn: foundIsbn,
                        title: title,
                        author: author,
                        cover: thumb
                    });
                });
            }
            return list;
        })
        .catch(function() { return []; });

    var wpBookPromise = searchBookViaWikipediaAndOpenBd(kw);

    return Promise.all([wpBookPromise, gbPromise]).then(function(results) {
        var wpList = results[0] || [];
        var gbList = results[1] || [];
        var merged = [];
        var seenKey = Object.create(null);

        function addBookCand(c) {
            if (!c || !c.title) return;
            var normIsbn = c.isbn ? toIsbn13(c.isbn) : "";
            var k = normIsbn ? ("isbn:" + normIsbn) : ("title:" + c.title.replace(/\s+/g, ""));
            if (seenKey[k]) {
                var existing = seenKey[k];
                if (!existing.cover && c.cover) existing.cover = c.cover;
                if (!existing.author && c.author) existing.author = c.author;
                if (!existing.isbn && c.isbn) existing.isbn = c.isbn;
                return;
            }
            if (!c.cover && c.isbn) {
                c.cover = bookCoverCache[c.isbn] || bookCoverCache[normIsbn] || "";
            }
            seenKey[k] = c;
            merged.push(c);
        }

        wpList.forEach(function(wpItem) {
            if (!wpItem.cover) {
                for (var i = 0; i < gbList.length; i++) {
                    var gbItem = gbList[i];
                    if (gbItem.cover && (gbItem.title.indexOf(wpItem.title) !== -1 || wpItem.title.indexOf(gbItem.title) !== -1)) {
                        wpItem.cover = gbItem.cover;
                        break;
                    }
                }
            }
        });

        wpList.forEach(addBookCand);
        gbList.forEach(addBookCand);
        return merged.slice(0, 6);
    });
}

function fetchCoverUrlForBook(book) {
    if (!book) return Promise.resolve("");
    var isbn = (book.isbn || "").trim();
    var isbn13 = isbn ? (toIsbn13(isbn) || isbn) : "";
    var title = (book.title || "").trim();
    var author = (book.author || "").trim();

    var openBdQuery = (isbn13 && isbn13 !== isbn) ? (isbn13 + "," + isbn) : isbn13;
    var openBdPromise = openBdQuery
        ? fetch("https://api.openbd.jp/v1/get?isbn=" + encodeURIComponent(openBdQuery))
            .then(function(res) { return res.ok ? res.json() : null; })
            .then(function(arr) {
                if (!Array.isArray(arr)) return "";
                for (var i = 0; i < arr.length; i++) {
                    var cov = extractCoverFromOpenBdEntry(arr[i]);
                    if (cov) return cov;
                }
                return "";
            })
            .catch(function() { return ""; })
        : Promise.resolve("");

    return openBdPromise.then(function(openBdCover) {
        if (openBdCover) return openBdCover;

        var gbQuery = isbn13
            ? ("isbn:" + encodeURIComponent(isbn13) + "&maxResults=5")
            : (encodeURIComponent(title + (author ? (" " + author) : "")) + "&langRestrict=ja&maxResults=10");
        var gbUrl = "https://www.googleapis.com/books/v1/volumes?q=" + gbQuery;
        return fetch(gbUrl)
            .then(function(r) { return r.ok ? r.json() : null; })
            .then(function(d) {
                var t = (d && d.items) ? extractThumbFromGoogleBooksItems(d.items) : "";
                if (t) return t;

                if (isbn13 && title) {
                    var fallbackQuery = title + (author ? (" " + author) : "");
                    var titleGbUrl = "https://www.googleapis.com/books/v1/volumes?q=" + encodeURIComponent(fallbackQuery) + "&langRestrict=ja&maxResults=10";
                    return fetch(titleGbUrl)
                        .then(function(r2) { return r2.ok ? r2.json() : null; })
                        .then(function(d2) {
                            return (d2 && d2.items) ? extractThumbFromGoogleBooksItems(d2.items) : "";
                        });
                }
                return "";
            })
            .catch(function() { return ""; });
    });
}

// ==================== Wiktionary / Wikipedia 意味取得 API ====================

var MEANING_MAX_DISPLAY_LEN = 180;

function normalizeLookupWord(rawWord) {
    if (!rawWord) return "";
    return String(rawWord)
        .replace(/[\u200B-\u200F\u202A-\u202E\uFEFF\u00AD]/g, "")
        .replace(/[Ａ-Ｚａ-ｚ０-９]/g, function(ch) {
            return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
        })
        .replace(/[’‘`]/g, "'")
        .replace(/[‐‑‒–—−]/g, "-")
        .replace(/[\s　]+/g, " ")
        .trim();
}

function hasJapaneseChar(str) {
    return /[\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF々]/.test(str || "");
}

function hasKanjiChar(str) {
    return /[\u4E00-\u9FFF\u3400-\u4DBF々]/.test(str || "");
}

function isKatakanaLoanwordTarget(str) {
    var s = normalizeLookupWord(str);
    if (!s || hasKanjiChar(s) || /[A-Za-z]/.test(s)) return false;
    var kataMatches = s.match(/[ァ-ヶ]/g);
    return Boolean(kataMatches && kataMatches.length >= 2);
}

function cleanEnglishOriginLabel(raw) {
    if (!raw) return "";
    var s = String(raw)
        .replace(/\[\[(?:[^\]|]*\|)?([^\]]+)\]\]/g, "$1")
        .replace(/'{2,}/g, "")
        .replace(/\[[^\]]*\]/g, "")
        .replace(/\/[^\/]*\//g, "")
        .replace(/[「」『』""''<>]/g, "")
        .replace(/\s+/g, " ")
        .trim();
    if (!s || s.length < 2 || s.length > 40) return "";
    if (!/^[A-Za-z][A-Za-z0-9\s\-'.]{1,39}$/.test(s)) return "";
    if (/^(?:en|ja|eng|english|wikipedia|wiktionary)$/i.test(s)) return "";
    return s;
}

function extractEnglishOriginFromWiktionaryLine(line) {
    if (!line) return "";
    var tplRegex = /\{\{([^{}]+)\}\}/g;
    var tm;
    while ((tm = tplRegex.exec(line)) !== null) {
        var parts = tm[1].split("|");
        var tplName = (parts[0] || "").trim().toLowerCase();
        var posArgs = [];
        var altArg = "";
        for (var i = 1; i < parts.length; i++) {
            var seg = parts[i].trim();
            if (/^[a-z0-9_-]+\s*=/.test(seg)) {
                if (/^alt\s*=/.test(seg)) {
                    altArg = seg.replace(/^alt\s*=/, "").trim();
                }
                continue;
            }
            posArgs.push(seg);
        }
        if (/^(?:bor\+?|der|lbor|ubor|ul|cal|calque|sl|psm)$/.test(tplName)) {
            if (posArgs[1] && posArgs[1].toLowerCase() === "en") {
                var cand = cleanEnglishOriginLabel(altArg || posArgs[2] || "");
                if (cand) return cand;
            }
        } else if (/^(?:m|l|mention|link)$/.test(tplName)) {
            if (posArgs[0] && posArgs[0].toLowerCase() === "en") {
                var mCand = cleanEnglishOriginLabel(altArg || posArgs[1] || "");
                if (mCand) return mCand;
            }
        }
    }

    if (/(?:英語|\{\{\s*(?:en|etyl\|en)\b|英\s*[:：])/i.test(line)) {
        var linkMatch = line.match(/\[\[(?:[^\]|]*\|)?([A-Za-z][A-Za-z0-9\s\-'.]{1,39})\]\]/);
        if (linkMatch) {
            var lCand = cleanEnglishOriginLabel(linkMatch[1]);
            if (lCand) return lCand;
        }
        var quoteMatch = line.match(/(?:''|「|")([A-Za-z][A-Za-z0-9\s\-'.]{1,39})(?:''|」|")/);
        if (quoteMatch) {
            var qCand = cleanEnglishOriginLabel(quoteMatch[1]);
            if (qCand) return qCand;
        }
        var colonMatch = line.match(/英(?:語)?\s*[:：]\s*([A-Za-z][A-Za-z0-9\s\-'.]{1,39})/);
        if (colonMatch) {
            var cCand = cleanEnglishOriginLabel(colonMatch[1]);
            if (cCand) return cCand;
        }
    }
    return "";
}

function extractEnglishOriginFromWikipediaLead(extractText) {
    if (!extractText) return "";
    var parenMatch = extractText.match(/^[^（\(]{1,35}[（\(]([^）\)]{1,120})[）\)]/);
    if (!parenMatch) return "";
    var inside = parenMatch[1];

    var enLabelMatch = inside.match(/(?:英(?:語)?|English)\s*[:：]\s*([^、,;；）\)]+)/i);
    if (enLabelMatch) {
        return cleanEnglishOriginLabel(enLabelMatch[1]);
    }

    if (/(?:独|仏|羅|希|伊|西|蘭|露|葡|韓|中)(?:語)?\s*[:：]|(?:ドイツ|フランス|ラテン|ギリシア|ギリシャ|イタリア|スペイン|オランダ|ロシア|ポルトガル)語/.test(inside)) {
        return "";
    }

    var firstPart = inside.split(/[、,;；]/)[0];
    return cleanEnglishOriginLabel(firstPart);
}

function isEnglishWord(str) {
    var s = normalizeLookupWord(str);
    if (!s) return false;
    return /[A-Za-z]/.test(s) && !hasJapaneseChar(s);
}

function detectWordLanguage(str) {
    if (hasJapaneseChar(str)) return "ja";
    if (isEnglishWord(str)) return "en";
    return "other";
}

function isKanaReading(str) {
    return /^[ぁ-んァ-ヶー・]{1,25}$/.test((str || "").trim());
}

function hiraganaToKatakana(str) {
    return String(str || "").replace(/[ぁ-ゖ]/g, function(ch) {
        return String.fromCharCode(ch.charCodeAt(0) + 0x60);
    });
}

function katakanaToHiragana(str) {
    return String(str || "").replace(/[ァ-ヶ]/g, function(ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0x60);
    });
}

function pushUniqueTerm(list, term, maxLen) {
    var t = (term || "").trim();
    if (!t) return;
    if (maxLen && list.length >= maxLen) return;
    if (list.indexOf(t) === -1) {
        list.push(t);
    }
}

function extractSearchTerms(rawWord) {
    var terms = [];
    var s = normalizeLookupWord(rawWord);
    if (!s) return terms;

    var parenMatches = s.match(/[（\x28]([^）\x29]+)[）\x29]/g);
    var withoutParens = s.replace(/[（\x28][^）\x29]+[）\x29]/g, " ").replace(/\s+/g, " ").trim();
    var primary = withoutParens || s;
    var lang = detectWordLanguage(primary);

    if (lang === "en") {
        var lower = primary.toLowerCase();
        var isAcronym = /^[A-Z0-9.-]{2,}$/.test(primary);
        if (isAcronym) {
            pushUniqueTerm(terms, primary);
            pushUniqueTerm(terms, lower);
        } else {
            pushUniqueTerm(terms, lower);
            pushUniqueTerm(terms, primary);
        }
        if (primary.indexOf("-") !== -1) {
            pushUniqueTerm(terms, lower.replace(/-/g, " "));
        }
    } else {
        pushUniqueTerm(terms, primary);
        var parts = primary.split(/[\s　]+/).filter(Boolean);
        if (parts.length > 1) {
            parts.forEach(function(p) {
                pushUniqueTerm(terms, p);
            });
        }
    }

    if (parenMatches) {
        parenMatches.forEach(function(pm) {
            var inner = pm.slice(1, -1).trim();
            if (inner) {
                pushUniqueTerm(terms, inner);
                if (isEnglishWord(inner)) {
                    pushUniqueTerm(terms, inner.toLowerCase());
                }
            }
        });
    }

    pushUniqueTerm(terms, s);
    return terms;
}

// 英語の活用形・派生形から原形候補を生成（完全一致で見つからない場合のフォールバック用）
function generateEnglishLemmaCandidates(rawWord) {
    var w = normalizeLookupWord(rawWord).toLowerCase();
    var cands = [];
    if (!w || !/^[a-z][a-z'-]*$/.test(w) || w.length < 3) return cands;

    function add(c) {
        if (c && c !== w && c.length >= 2) {
            pushUniqueTerm(cands, c, 8);
        }
    }

    // 複数形・三人称単数現在
    if (/ies$/.test(w) && w.length >= 4) {
        add(w.slice(0, -3) + "y");
    }
    if (/ves$/.test(w) && w.length >= 4) {
        add(w.slice(0, -3) + "f");
        add(w.slice(0, -3) + "fe");
    }
    if (/(?:ches|shes|sses|xes|zes|oes)$/.test(w) && w.length >= 5) {
        add(w.slice(0, -2));
    }
    if (/s$/.test(w) && !/(?:ss|us|is)$/.test(w) && w.length >= 4) {
        add(w.slice(0, -1));
    }

    // 過去形・過去分詞
    if (/ied$/.test(w) && w.length >= 4) {
        add(w.slice(0, -3) + "y");
    }
    if (/ed$/.test(w) && w.length >= 4) {
        var edBase = w.slice(0, -2);
        add(edBase);
        add(w.slice(0, -1)); // -d のみ除去（e終わり動詞: loved -> love）
        if (edBase.length >= 3 && /([bcdfghjklmnpqrstvwxyz])\1$/.test(edBase)) {
            add(edBase.slice(0, -1)); // stopped -> stop
        }
    }

    // 現在分詞・動名詞
    if (/ying$/.test(w) && w.length >= 5) {
        add(w.slice(0, -4) + "ie"); // dying -> die
    }
    if (/ing$/.test(w) && w.length >= 5) {
        var ingBase = w.slice(0, -3);
        add(ingBase);
        add(ingBase + "e"); // making -> make
        if (ingBase.length >= 3 && /([bcdfghjklmnpqrstvwxyz])\1$/.test(ingBase)) {
            add(ingBase.slice(0, -1)); // running -> run
        }
    }

    // 比較級・最上級
    if (/ier$/.test(w) && w.length >= 5) {
        add(w.slice(0, -3) + "y");
    } else if (/er$/.test(w) && w.length >= 4) {
        var erBase = w.slice(0, -2);
        add(erBase);
        add(w.slice(0, -1));
        if (erBase.length >= 3 && /([bcdfghjklmnpqrstvwxyz])\1$/.test(erBase)) {
            add(erBase.slice(0, -1));
        }
    }
    if (/iest$/.test(w) && w.length >= 6) {
        add(w.slice(0, -4) + "y");
    } else if (/est$/.test(w) && w.length >= 5) {
        var estBase = w.slice(0, -3);
        add(estBase);
        add(w.slice(0, -2));
        if (estBase.length >= 3 && /([bcdfghjklmnpqrstvwxyz])\1$/.test(estBase)) {
            add(estBase.slice(0, -1));
        }
    }

    // 副詞 (-ly)
    if (/ily$/.test(w) && w.length >= 5) {
        add(w.slice(0, -3) + "y");
    } else if (/ally$/.test(w) && w.length >= 6) {
        add(w.slice(0, -2)); // dramatically -> dramatical
        add(w.slice(0, -4) + "ic"); // basically -> basic
    } else if (/ly$/.test(w) && w.length >= 5) {
        add(w.slice(0, -2));
        add(w.slice(0, -2) + "e");
    }

    return cands;
}

// 日本語の活用形・接尾表現から基本形候補を生成（フォールバック用）
function generateJapaneseBaseCandidates(rawWord) {
    var w = normalizeLookupWord(rawWord);
    var cands = [];
    if (!w || !hasJapaneseChar(w) || w.length < 2) return cands;

    function add(c) {
        if (c && c !== w && c.length >= 1) {
            pushUniqueTerm(cands, c, 8);
        }
    }

    // サ変・トタル・形容動詞・表現の語尾除去
    var suffixPatterns = [
        /(?:とさせる|とされる|とする|とした|として|としている|している|される|させる|できる)$/,
        /(?:する|した|して|しない|します|せず)$/,
        /(?:的な|的に|的)$/,
        /(?:たる|なる)$/,
        /(?:な|だ|に|の|と)$/
    ];
    for (var i = 0; i < suffixPatterns.length; i++) {
        var stripped = w.replace(suffixPatterns[i], "");
        if (stripped && stripped !== w && stripped.length >= 2) {
            add(stripped);
        } else if (stripped && stripped !== w && stripped.length === 1 && hasKanjiChar(stripped) && /(?:とした|とする|たる)$/.test(w)) {
            add(stripped); // 凛とした -> 凛
        }
    }

    // 形容詞の活用・名詞化
    if (/(?:かった|くて|くない|くなかった|ければ|さ)$/.test(w)) {
        var adjStem = w.replace(/(?:かった|くて|くない|くなかった|ければ|さ)$/, "");
        if (adjStem.length >= 1) {
            add(adjStem + "い");
        }
    }

    // 動詞のタ形・テ形から終止形候補
    if (/(?:った|って)$/.test(w) && w.length >= 3) {
        var stem1 = w.slice(0, -2);
        add(stem1 + "る");
        add(stem1 + "う");
        add(stem1 + "つ");
    } else if (/(?:んだ|んで)$/.test(w) && w.length >= 3) {
        var stem2 = w.slice(0, -2);
        add(stem2 + "む");
        add(stem2 + "ぶ");
        add(stem2 + "ぬ");
    } else if (/(?:いた|いて)$/.test(w) && w.length >= 3) {
        add(w.slice(0, -2) + "く");
    } else if (/(?:いだ|いで)$/.test(w) && w.length >= 3) {
        add(w.slice(0, -2) + "ぐ");
    } else if (/(?:した|して)$/.test(w) && w.length >= 3) {
        add(w.slice(0, -2) + "す");
    } else if (/(?:た|て)$/.test(w) && w.length >= 3 && hasKanjiChar(w)) {
        add(w.slice(0, -1) + "る");
    }

    // ひらがな・カタカナ相互変換（かなのみの場合）
    if (/^[ぁ-ゖー]+$/.test(w)) {
        add(hiraganaToKatakana(w));
    } else if (/^[ァ-ヶー]+$/.test(w)) {
        add(katakanaToHiragana(w));
    }

    return cands;
}

function cleanRubyMarkers(str) {
    return String(str || "").replace(/[%^]/g, "").replace(/\./g, "").trim();
}

function getPositionalTemplateArgs(parts, startIdx) {
    var out = [];
    for (var i = startIdx; i < parts.length; i++) {
        var p = parts[i].trim();
        if (!p) continue;
        if (/^[a-zA-Z0-9_-]+=/.test(p)) continue;
        out.push(p);
    }
    return out;
}

function getNamedTemplateArg(parts, name) {
    var prefix = name + "=";
    for (var i = 1; i < parts.length; i++) {
        var p = parts[i].trim();
        if (p.indexOf(prefix) === 0) {
            return p.slice(prefix.length).trim();
        }
    }
    return "";
}

function expandWikitextTemplate(match, inner) {
    var parts = inner.split("|");
    var rawName = (parts[0] || "").trim();
    var tplName = rawName.toLowerCase();

    // ルビ系
    if (tplName === "ruby" || tplName === "furi" || tplName === "振り仮名") {
        var rb = (parts[1] || "").trim();
        var rt = (parts[2] || "").trim();
        return rt ? (rb + "（" + rt + "）") : rb;
    }

    // 日本語リンク系 {{ja-r|漢字|よみ}}, {{ja-l|漢字|よみ}}
    if (tplName === "ja-r" || tplName === "ja-l") {
        var jaWord = cleanRubyMarkers(parts[1] || "");
        return jaWord;
    }

    // 汎用リンク・言及テンプレート {{l|en|word}}, {{m|ja|言葉}}, {{w|記事}}
    if (tplName === "l" || tplName === "link" || tplName === "m" || tplName === "mention" || tplName === "ll" || tplName === "lang") {
        var alt = getNamedTemplateArg(parts, "alt");
        if (alt) return alt;
        var pos = getPositionalTemplateArgs(parts, 2);
        return pos[1] || pos[0] || "";
    }
    if (tplName === "w" || tplName === "pedia" || tplName === "wikipedia") {
        var wPos = getPositionalTemplateArgs(parts, 1);
        return wPos[1] || wPos[0] || "";
    }

    // 非定義注釈 {{n-g|...}}, {{non-gloss definition|...}}, {{non-gloss|...}}
    if (tplName === "n-g" || tplName === "non-gloss" || tplName === "non-gloss definition" || tplName === "ngd") {
        var ngPos = getPositionalTemplateArgs(parts, 1);
        return ngPos[0] || "";
    }

    // 補足・グロス {{gloss|...}}, {{gl|...}}, {{q|...}}, {{qual|...}}, {{qualifier|...}}
    if (tplName === "gloss" || tplName === "gl" || tplName === "q" || tplName === "qual" || tplName === "qualifier" || tplName === "i") {
        var qPos = getPositionalTemplateArgs(parts, 1);
        return qPos.length > 0 ? ("（" + qPos.join("・") + "）") : "";
    }

    // ラベル {{lb|en|formal|archaic}}, {{label|...}}, {{tlb|...}}, {{context|...}}
    if (tplName === "lb" || tplName === "label" || tplName === "tlb" || tplName === "context" || tplName === "cx") {
        var startIdx = (tplName === "context" || tplName === "cx") ? 1 : 2;
        var labels = getPositionalTemplateArgs(parts, startIdx).filter(function(lbl) {
            return lbl !== "_" && lbl !== "and" && lbl !== "or" && lbl !== "chiefly" && lbl !== "especially";
        });
        if (labels.length > 0) {
            return "（" + labels.slice(0, 3).join("・") + "）";
        }
        return "";
    }

    // 日本語版Wiktionaryの分野・位相タグ単体テンプレート {{古語}}, {{医学}}, {{俗語}} 等
    if (parts.length === 1 && /^(?:古語|文語|口語|俗語|廃語|死語|比喩|転義|方言|雅語|敬語|謙譲語|尊敬語|丁寧語|幼児語|医学|数学|哲学|心理学|仏教|神道|キリスト教|法律|経済|金融|化学|物理|物理学|生物|生物学|地学|天文学|音楽|美術|文学|建築|言語学|文法|コンピュータ|情報技術|インターネット|軍事|歴史|スポーツ|料理|植物|動物|鳥類|魚類|昆虫|鉱物)$/.test(rawName)) {
        return "（" + rawName + "）";
    }

    return "";
}

function cleanWikitextMarkup(str) {
    if (!str) return "";
    var s = String(str);
    s = s.replace(/<ref[^>]*>[\s\S]*?<\/ref>/gi, "").replace(/<ref[^>]*\/>/gi, "");
    s = s.replace(/<!--[\s\S]*?-->/g, "");
    // 内側のテンプレートから順に展開・除去（最大6パス）
    for (var pass = 0; pass < 6 && /\{\{[^{}]*\}\}/.test(s); pass++) {
        s = s.replace(/\{\{([^{}]*)\}\}/g, expandWikitextTemplate);
    }
    s = s.replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, "$1");
    s = s.replace(/'''+/g, "").replace(/''/g, "");
    s = s.replace(/<[^>]+>/g, "");
    s = s.replace(/（\s*）/g, "").replace(/\(\s*\)/g, "");
    s = s.replace(/^[\s、,・:：;；]+/, "");
    return s.replace(/\s+/g, " ").trim();
}

function normalizeKanaReadingCandidate(str) {
    if (!str) return "";
    var s = String(str)
        .replace(/'''+/g, "")
        .replace(/''/g, "")
        .replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, "$1")
        .replace(/\s*[\[（(]\d+[\]）)]\s*$/g, "")
        .replace(/[.．]/g, "")
        .trim();
    return isKanaReading(s) ? s : "";
}

function extractReadingFromWiktionaryLine(line) {
    if (!line) return "";
    // 1. {{ja-noun|よみ}}, {{ja-verb|よみ}}, {{ja-r|漢字|よみ}}, {{読み|よみ}}, {{pron|よみ|ja}} 等（ja-kanjitab は除外）
    var tplMatches = line.match(/\{\{([^}]+)\}\}/g);
    if (tplMatches) {
        for (var i = 0; i < tplMatches.length; i++) {
            var inner = tplMatches[i].slice(2, -2);
            var parts = inner.split("|");
            var tplName = (parts[0] || "").trim().toLowerCase();
            if (/^(ja-(?!kanjitab|see)|読み|pron)/.test(tplName)) {
                for (var j = 1; j < parts.length; j++) {
                    var arg = cleanRubyMarkers(parts[j].replace(/^[a-z0-9_]+=/i, "").trim());
                    var normArg = normalizeKanaReadingCandidate(arg);
                    if (normArg) {
                        return normArg;
                    }
                }
            }
        }
    }
    var unwrapLangTpl = function(str) {
        return str.replace(/\{\{(?:l|m|lang)\|[a-z-]+\|([^|\}]+)[^}]*\}\}/gi, "$1");
    };
    // 2. * 読み: よみ / * ひらがな: よみ
    var labelMatch = line.match(/^\*+\s*(?:'''|\[\[)?(?:読み|よみ|ひらがな|カタカナ|発音)(?:'''|\]\])?\s*[:：]\s*(.+)$/);
    if (labelMatch) {
        var cleanedLabelVal = cleanWikitextMarkup(unwrapLangTpl(labelMatch[1])).split(/[、,・\s/／]/)[0].trim();
        var normLabel = normalizeKanaReadingCandidate(cleanedLabelVal);
        if (normLabel) {
            return normLabel;
        }
    }
    // 3. 見出し語行のルビ展開: '''{{ruby|捗|はかど}}る''' 等（定義行 # / * / : は除外）
    if (!/^[#*:]/.test(line) && /\{\{(?:ruby|furi|振り仮名)\|/i.test(line)) {
        var rubyExpanded = line
            .replace(/\{\{(?:ruby|furi|振り仮名)\|[^|}]+\|([^|}]+)[^}]*\}\}/gi, "$1")
            .replace(/\{\{[^}]+\}\}/g, "")
            .trim();
        var normRuby = normalizeKanaReadingCandidate(rubyExpanded);
        if (normRuby) {
            return normRuby;
        }
    }
    // 4. 見出し語行の括弧内読み: '''見出し語'''（よみ）, [[見出し語]]（[[よみ]]） 等（定義行 # / * は除外）
    if (!/^[#*:]/.test(line)) {
        var parenMatch = line.match(/[（\(]([^）\)\n]{1,50})[）\)]/);
        if (parenMatch) {
            var parenVal = cleanWikitextMarkup(unwrapLangTpl(parenMatch[1])).split(/[、,・\s/／;:]/)[0].trim();
            var normParen = normalizeKanaReadingCandidate(parenVal);
            if (normParen) {
                return normParen;
            }
        }
    }
    return "";
}

function isTargetLanguageHeader(line, targetLang, wikiLang) {
    if (wikiLang === "en") {
        if (targetLang === "en") {
            return /^==\s*English\s*==$/i.test(line);
        }
        if (targetLang === "ja") {
            return /^==\s*Japanese\s*==$/i.test(line);
        }
        return /^==\s*(?:English|Translingual)\s*==$/i.test(line);
    }
    // ja.wiktionary.org
    if (targetLang === "en") {
        return /\{\{\s*(?:en|L\|en)\s*\}\}|英語/i.test(line);
    }
    if (targetLang === "ja") {
        return /\{\{\s*(?:ja|L\|ja|kanji|mul)\s*\}\}|日本語|漢字/i.test(line);
    }
    return /\{\{\s*(?:ja|L\|ja|en|L\|en|mul)\s*\}\}|日本語|英語/i.test(line);
}

function isNonDefinitionSubheader(line) {
    return /語源|発音|翻訳|訳語|類義語|同義語|対義語|反対語|関連語|派生語|複合語|参考文献|参照|脚注|出典|アナグラム|用法|活用|表記|異表記|漢字|Etymology|Pronunciation|Synonyms|Antonyms|Hypernyms|Hyponyms|Derived terms|Related terms|Translations|References|Anagrams|Usage notes|See also|Further reading|Declension|Conjugation|Alternative forms|Descendants|Coordinate terms/i.test(line);
}

function isMeaningSubheader(line) {
    return /意義|意味|語義|名詞|動詞|形容詞|形容動詞|副詞|接続詞|感動詞|間投詞|助詞|助動詞|連体詞|代名詞|接頭辞|接尾辞|成句|熟語|ことわざ|慣用句|表現|略語|記号|Noun|Verb|Adjective|Adverb|Preposition|Conjunction|Interjection|Pronoun|Phrase|Idiom|Proverb|Determiner|Article|Prefix|Suffix|Initialism|Acronym|Contraction|Numeral/i.test(line);
}

// 参照・活用形テンプレートから元の見出し語（リダイレクト先）を抽出
function extractWiktionaryLemmaTargets(wikitext, targetLang, wikiLang) {
    var targets = [];
    if (!wikitext) return targets;
    var lines = wikitext.split("\n");
    var hasLangHeader = /^==[^=].*==$/m.test(wikitext);
    var inTargetLang = !hasLangHeader;

    function addTarget(t) {
        var clean = cleanRubyMarkers(t).replace(/\[\[(?:[^|\]]+\|)?([^\]]+)\]\]/g, "$1").trim();
        if (clean && clean.length >= 1 && clean.length <= 60) {
            pushUniqueTerm(targets, clean, 4);
        }
    }

    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;

        if (/^==[^=].*==$/.test(line)) {
            inTargetLang = isTargetLanguageHeader(line, targetLang, wikiLang);
            continue;
        }
        if (!inTargetLang) continue;

        // {{ja-see|...}}, {{ja-see-kango|...}}
        var jaSeeMatch = line.match(/\{\{(?:ja-see|ja-see-kango)\|([^}]+)\}\}/i);
        if (jaSeeMatch) {
            var seeParts = getPositionalTemplateArgs(jaSeeMatch[1].split("|"), 0);
            seeParts.forEach(addTarget);
        }

        // 英語・多言語の活用形 / 異表記テンプレート
        var formTplMatches = line.match(/\{\{([^{}]+)\}\}/g);
        if (formTplMatches) {
            for (var j = 0; j < formTplMatches.length; j++) {
                var inner = formTplMatches[j].slice(2, -2);
                var parts = inner.split("|");
                var tplName = (parts[0] || "").trim().toLowerCase();

                if (/^(?:en-past of|en-simple past of|en-past participle of|en-ing form of|en-third-person singular of|en-comparative of|en-superlative of|en-plural of|en-archaic|en-obsolete)/.test(tplName)) {
                    var enPos = getPositionalTemplateArgs(parts, 1);
                    if (enPos[0]) addTarget(enPos[0]);
                } else if (/^(?:plural of|past of|simple past of|past participle of|present participle of|inflection of|infl of|form of|comparative of|superlative of|alternative form of|alternative spelling of|alt form|altform|spelling of|obsolete spelling of|archaic spelling of|dated spelling of|short for|abbreviation of|initialism of|acronym of|clipping of|eye dialect of|misspelling of|gerund of|feminine of|masculine of|participle of|verbal noun of|ja-altread)$/.test(tplName)) {
                    var fPos = getPositionalTemplateArgs(parts, 1);
                    if (fPos.length >= 2 && /^[a-z]{2,3}(?:-[a-z0-9]+)?$/i.test(fPos[0])) {
                        addTarget(fPos[1]);
                    } else if (fPos[0]) {
                        addTarget(fPos[0]);
                    }
                }
            }
        }

        // 日本語Wiktionaryの「[[...]]の漢字表記」「[[...]]を参照」パターン
        if (/^#(?![:*#])/.test(line)) {
            var jpRefMatch = line.match(/^#\s*[「『]?\[\[(?:[^|\]]+\|)?([^\]]+)\]\][」』]?\s*(?:の(?:漢字表記|仮名表記|平仮名表記|片仮名表記|別表記|異表記|旧字体|略表記|古語|活用形|連用形|過去形|複数形|比較級|最上級|現在分詞|過去分詞)|を?参照|に同じ)/);
            if (jpRefMatch && jpRefMatch[1]) {
                addTarget(jpRefMatch[1]);
            }
        }
    }

    return targets;
}

// en.wiktionary.org の Translations セクションから日本語訳を抽出
function extractJapaneseTranslationsFromEnWiktionary(wikitext) {
    var results = [];
    if (!wikitext) return results;
    var lines = wikitext.split("\n");
    var inEnglish = false;
    var inTranslations = false;
    var currentGloss = "";

    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;

        if (/^==[^=].*==$/.test(line)) {
            inEnglish = /^==\s*English\s*==$/i.test(line);
            inTranslations = false;
            currentGloss = "";
            continue;
        }
        if (!inEnglish) continue;

        if (/^===+.*===+$/.test(line)) {
            inTranslations = /^===+\s*Translations\s*===+$/i.test(line);
            currentGloss = "";
            continue;
        }
        if (!inTranslations) continue;

        var topMatch = line.match(/\{\{trans-top\|([^|}]+)/i);
        if (topMatch) {
            currentGloss = cleanWikitextMarkup(topMatch[1]);
            if (currentGloss.length > 32) {
                currentGloss = currentGloss.slice(0, 31) + "…";
            }
            continue;
        }
        if (/\{\{trans-bottom/i.test(line)) {
            currentGloss = "";
            continue;
        }

        if (/^\*+\s*Japanese\s*:/i.test(line)) {
            var jaWords = [];
            var tRegex = /\{\{t\+?(?:-simple|-check)?\|ja\|([^}]+)\}\}/gi;
            var m;
            while ((m = tRegex.exec(line)) !== null) {
                var args = m[1].split("|");
                var word = cleanRubyMarkers(args[0] || "");
                if (word && hasJapaneseChar(word) && jaWords.indexOf(word) === -1) {
                    jaWords.push(word);
                }
                if (jaWords.length >= 4) break;
            }
            if (jaWords.length > 0) {
                var entry = jaWords.join("、");
                if (entry.length > MEANING_MAX_DISPLAY_LEN) {
                    entry = entry.slice(0, MEANING_MAX_DISPLAY_LEN - 1) + "…";
                }
                if (results.indexOf(entry) === -1) {
                    results.push(entry);
                }
                if (results.length >= 3) break;
            }
        }
    }

    return results;
}

function isPureCrossRefDefinition(cleaned) {
    if (!cleaned) return true;
    return /^(?:「[^」]+」|[^。、]{1,20})(?:の(?:漢字表記|仮名表記|別表記|異表記|旧字体)|を?参照|に同じ)[。.]?$/.test(cleaned);
}

function parseWiktionaryWikitext(wikitext, targetWord, options) {
    var opts = options || {};
    var wikiLang = opts.wikiLang || "ja";
    var targetLang = opts.targetLang || detectWordLanguage(targetWord);
    var prefixTag = opts.prefixTag || "";

    var results = [];
    var readings = [];
    var wordReading = "";
    var englishOrigin = "";
    var lines = String(wikitext || "").split("\n");
    var hasLangHeader = /^==[^=].*==$/m.test(wikitext || "");
    var inTargetLangSection = !hasLangHeader;
    var inMeaningSection = false;
    var inNonDefSection = false;
    var inEtymologySection = false;
    var targetHasKanji = (targetLang === "ja" && hasKanjiChar(targetWord));
    var targetIsKatakanaLoanword = (targetLang === "ja" && isKatakanaLoanwordTarget(targetWord));

    for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (!line) continue;

        if (/^==[^=].*==$/.test(line)) {
            inTargetLangSection = isTargetLanguageHeader(line, targetLang, wikiLang);
            inMeaningSection = false;
            inNonDefSection = false;
            inEtymologySection = false;
            continue;
        }

        if (!inTargetLangSection) {
            continue;
        }

        if (/^=+.*=+$/.test(line)) {
            inEtymologySection = /語源|Etymology/i.test(line);
            if (isNonDefinitionSubheader(line)) {
                inNonDefSection = true;
                inMeaningSection = false;
            } else if (isMeaningSubheader(line)) {
                inNonDefSection = false;
                inMeaningSection = true;
            } else {
                inNonDefSection = false;
                inMeaningSection = false;
            }
            if (targetHasKanji && !wordReading) {
                wordReading = extractReadingFromWiktionaryLine(line);
            }
            continue;
        }

        if (targetIsKatakanaLoanword && !englishOrigin && inEtymologySection) {
            englishOrigin = extractEnglishOriginFromWiktionaryLine(line);
        }

        if (targetHasKanji && !wordReading) {
            var lineReading = extractReadingFromWiktionaryLine(line);
            if (lineReading) {
                wordReading = lineReading;
            }
        }

        if (wikiLang === "ja" && targetLang === "ja" && /^\*+\s*(?:'''|\[\[)?(?:音読み?|訓読み?|字音|字訓)(?:'''|\]\])?\s*[:：]/.test(line)) {
            var rClean = cleanWikitextMarkup(line.replace(/^\*+\s*/, ""));
            if (rClean && readings.length < 2) {
                readings.push(rClean);
            }
            continue;
        }

        if (inNonDefSection) {
            continue;
        }

        if (/^#(?![:*#])/.test(line) || (inMeaningSection && wikiLang === "ja" && /^\*(?![:*])/.test(line))) {
            if (results.length < 3) {
                var body = line.replace(/^[#*]+\s*/, "");
                // 純粋な活用形・参照テンプレートのみの行はスキップ（別途lemma追跡で本義を取得するため）
                if (/^\{\{(?:en-past of|en-simple past of|en-past participle of|en-ing form of|en-third-person singular of|en-comparative of|en-superlative of|en-plural of|plural of|past of|simple past of|past participle of|present participle of|inflection of|infl of|form of|comparative of|superlative of|alternative form of|alternative spelling of|alt form|spelling of|ja-see)\|/i.test(body)) {
                    continue;
                }
                var cleaned = cleanWikitextMarkup(body);
                if (cleaned && cleaned.length >= 2 && cleaned !== targetWord && !isPureCrossRefDefinition(cleaned)) {
                    if (prefixTag && cleaned.indexOf(prefixTag) !== 0) {
                        cleaned = prefixTag + cleaned;
                    }
                    if (cleaned.length > MEANING_MAX_DISPLAY_LEN) {
                        cleaned = cleaned.slice(0, MEANING_MAX_DISPLAY_LEN - 1) + "…";
                    }
                    if (results.indexOf(cleaned) === -1) {
                        results.push(cleaned);
                    }
                }
            }
        }

        if (results.length >= 3 && (!targetHasKanji || wordReading) && (!targetIsKatakanaLoanword || englishOrigin)) {
            break;
        }
    }

    if (targetLang === "ja") {
        if (wikiLang === "ja" && readings.length > 0 && targetWord.length === 1) {
            var readingStr = "【" + readings.join(" / ") + "】";
            if (results.length > 0) {
                for (var r = 0; r < results.length; r++) {
                    if (results[r].indexOf("読み") === -1 && results[r].indexOf("【") !== 0) {
                        results[r] = readingStr + " " + results[r];
                    }
                }
            } else {
                results.push(readingStr);
            }
        } else if (wordReading && results.length > 0 && targetWord.indexOf(wordReading) === -1) {
            var prefix = "【" + wordReading + "】 ";
            for (var k = 0; k < results.length; k++) {
                if (results[k].indexOf("【") !== 0) {
                    results[k] = prefix + results[k];
                }
            }
        } else if (englishOrigin && results.length > 0) {
            var enPrefix = "【" + englishOrigin + "】 ";
            for (var eIdx = 0; eIdx < results.length; eIdx++) {
                if (results[eIdx].indexOf("【") !== 0) {
                    results[eIdx] = enPrefix + results[eIdx];
                }
            }
        }
    }

    return results;
}

function cleanWikipediaSummary(extractText, targetWord, wikiLang) {
    if (!extractText) return "";
    if (/曖昧さ回避|may refer to:/i.test(extractText)) return "";

    var isEnWiki = (wikiLang === "en");
    if (isEnWiki) {
        var enText = extractText.replace(/\([^\x29]{1,80}\)/g, "").replace(/\s+/g, " ").trim();
        var dotMatch = enText.match(/^.+?[.!?](?:\s|$)/);
        var enFirst = dotMatch ? dotMatch[0].trim() : enText;
        if (!enFirst || enFirst.length < 4) return "";
        var enRes = "[英Wiki] " + enFirst;
        if (enRes.length > MEANING_MAX_DISPLAY_LEN) {
            enRes = enRes.slice(0, MEANING_MAX_DISPLAY_LEN - 1) + "…";
        }
        return enRes;
    }

    var wikiReading = "";
    var wikiEnglishOrigin = "";
    if (hasKanjiChar(targetWord)) {
        var readingMatch = extractText.match(/^[^（\(]{1,30}[（\(]([^）\)]{1,50})[）\)]/);
        if (readingMatch) {
            var firstPart = readingMatch[1].split(/[、,・;:]/)[0].trim();
            if (isKanaReading(firstPart) && (!targetWord || targetWord.indexOf(firstPart) === -1)) {
                wikiReading = firstPart;
            }
        }
    } else if (isKatakanaLoanwordTarget(targetWord)) {
        wikiEnglishOrigin = extractEnglishOriginFromWikipediaLead(extractText);
    }
    var text = extractText.replace(/（[^）]{1,60}）/g, "").replace(/\([^\x29]{1,60}\)/g, "").trim();
    var firstSentence = text.split("。")[0];
    if (!firstSentence) return "";
    var match = firstSentence.match(/^.{1,25}?(?:とは、?|は、)\s*(.*)$/);
    if (match && match[1].trim().length >= 4) {
        firstSentence = match[1].trim();
    }
    var result = firstSentence + "。";
    if (wikiReading) {
        result = "【" + wikiReading + "】 " + result;
    } else if (wikiEnglishOrigin) {
        result = "【" + wikiEnglishOrigin + "】 " + result;
    }
    if (result.length > MEANING_MAX_DISPLAY_LEN) {
        result = result.slice(0, MEANING_MAX_DISPLAY_LEN - 1) + "…";
    }
    return result;
}

function wikitextHasHeadwordOrAlias(wikitext, term) {
    if (!wikitext || !term) return false;
    var lines = String(wikitext).split("\n");
    var hasLangHeader = /^==[^=].*==$/m.test(wikitext);
    var inJaSection = !hasLangHeader;
    var inNonDefSection = false;

    for (var i = 0; i < lines.length; i++) {
        var l = lines[i].trim();
        if (!l) continue;

        if (/^==[^=].*==$/.test(l)) {
            inJaSection = isTargetLanguageHeader(l, "ja", "ja");
            inNonDefSection = false;
            continue;
        }
        if (!inJaSection) continue;

        if (/^=+.*=+$/.test(l)) {
            inNonDefSection = isNonDefinitionSubheader(l);
            continue;
        }
        if (inNonDefSection || l.charAt(0) === "#") continue;

        if (l.indexOf(term) === -1) continue;

        // 見出し語太字・見出しテンプレート・明示的な表記行のみ一致とみなす（派生語・類義語・例文での言及は除外）
        if (/'''[^']*'''/.test(l)) {
            var boldMatches = l.match(/'''([^']+)'''/g) || [];
            for (var b = 0; b < boldMatches.length; b++) {
                if (boldMatches[b].indexOf(term) !== -1) return true;
            }
        }
        if (/\{\{(?:ja-(?:noun|verb|adj|pos|phrase|kanjitab|r|l)|見出し語)\|/i.test(l)) {
            return true;
        }
        if (/^\*+\s*(?:'''|\[\[)?(?:漢字|漢字表記|表記|別表記|異表記)(?:'''|\]\])?\s*[:：]/.test(l)) {
            return true;
        }
    }
    return false;
}

// MediaWiki query.pages をリクエストした titlesList の優先順で配列化
function orderMediaWikiPagesByTitles(data, titlesList) {
    var ordered = [];
    if (!data || !data.query || !data.query.pages) return ordered;
    var pages = data.query.pages;

    var normMap = Object.create(null);
    if (Array.isArray(data.query.normalized)) {
        data.query.normalized.forEach(function(n) {
            normMap[n.from] = n.to;
        });
    }
    var redirMap = Object.create(null);
    if (Array.isArray(data.query.redirects)) {
        data.query.redirects.forEach(function(r) {
            redirMap[r.from] = r.to;
        });
    }

    var pageByTitle = Object.create(null);
    var allValidPages = [];
    Object.keys(pages).forEach(function(pid) {
        var p = pages[pid];
        if (pid !== "-1" && p && p.revisions && p.revisions[0]) {
            pageByTitle[p.title] = p;
            allValidPages.push(p);
        }
    });

    var usedTitles = Object.create(null);
    (titlesList || []).forEach(function(reqTitle) {
        var cur = reqTitle;
        if (normMap[cur]) cur = normMap[cur];
        var guard = 0;
        while (redirMap[cur] && guard < 4) {
            cur = redirMap[cur];
            guard++;
        }
        var foundPage = pageByTitle[cur];
        if (foundPage && !usedTitles[foundPage.title]) {
            usedTitles[foundPage.title] = true;
            ordered.push(foundPage);
        }
    });

    allValidPages.forEach(function(p) {
        if (!usedTitles[p.title]) {
            usedTitles[p.title] = true;
            ordered.push(p);
        }
    });

    return ordered;
}

function fetchWiktionaryDefinitionsByTitles(titlesList, requiredReading, origTargetWord, options) {
    if (!titlesList || titlesList.length === 0) return Promise.resolve([]);
    var opts = options || {};
    var wikiLang = opts.wikiLang || "ja";
    var targetLang = opts.targetLang || detectWordLanguage(origTargetWord || titlesList[0]);
    var followRefs = (opts.followRefs !== false);
    var includeEnTranslations = Boolean(opts.includeEnTranslations);
    var japaneseTranslationsOnly = Boolean(opts.japaneseTranslationsOnly);
    var prefixTag = opts.prefixTag || "";

    var host = (wikiLang === "en") ? "en.wiktionary.org" : "ja.wiktionary.org";
    var titlesParam = titlesList.slice(0, 8).map(function(t) { return encodeURIComponent(t); }).join("|");
    var wiktRevUrl = "https://" + host + "/w/api.php?action=query&prop=revisions&rvprop=content&redirects=1&titles=" +
                     titlesParam + "&format=json&origin=*";

    var found = [];
    var refTargets = [];

    function pushFound(text) {
        if (text && found.indexOf(text) === -1 && found.length < 4) {
            found.push(text);
        }
    }

    return fetch(wiktRevUrl)
        .then(function(res) { return res.ok ? res.json() : null; })
        .then(function(data) {
            var orderedPages = orderMediaWikiPagesByTitles(data, titlesList);
            orderedPages.forEach(function(page) {
                var rev = page.revisions[0];
                var rawWikitext = rev["*"] || (rev.slots && rev.slots.main && rev.slots.main["*"]) || "";
                if (!rawWikitext) return;

                if (requiredReading) {
                    if (origTargetWord && hasKanjiChar(origTargetWord)) {
                        if (!wikitextHasHeadwordOrAlias(rawWikitext, requiredReading)) {
                            return;
                        }
                    } else if (rawWikitext.indexOf(requiredReading) === -1) {
                        return;
                    }
                }

                var pageTitle = page.title || "";

                // en.wiktionary.org の日本語訳（Translations）を優先抽出
                var jaTransCount = 0;
                if (wikiLang === "en" && targetLang === "en" && (includeEnTranslations || japaneseTranslationsOnly)) {
                    var jaTrans = extractJapaneseTranslationsFromEnWiktionary(rawWikitext);
                    jaTransCount = jaTrans.length;
                    jaTrans.forEach(pushFound);
                }

                var defs = [];
                if (!japaneseTranslationsOnly) {
                    defs = parseWiktionaryWikitext(rawWikitext, pageTitle, {
                        wikiLang: wikiLang,
                        targetLang: targetLang,
                        prefixTag: prefixTag
                    });
                    var usePageTitleAsReading = Boolean(
                        wikiLang === "ja" &&
                        targetLang === "ja" &&
                        origTargetWord &&
                        hasKanjiChar(origTargetWord) &&
                        isKanaReading(pageTitle)
                    );
                    defs.forEach(function(d) {
                        var itemText = (usePageTitleAsReading && d.indexOf("【") !== 0) ? ("【" + pageTitle + "】 " + d) : d;
                        pushFound(itemText);
                    });
                }

                if (followRefs && defs.length === 0 && jaTransCount === 0) {
                    var lemmas = extractWiktionaryLemmaTargets(rawWikitext, targetLang, wikiLang);
                    lemmas.forEach(function(lm) {
                        if (titlesList.indexOf(lm) === -1) {
                            pushUniqueTerm(refTargets, lm, 4);
                        }
                    });
                }
            });

            if (followRefs && found.length < 2 && refTargets.length > 0) {
                return fetchWiktionaryDefinitionsByTitles(refTargets, "", origTargetWord, {
                    wikiLang: wikiLang,
                    targetLang: targetLang,
                    followRefs: false,
                    includeEnTranslations: includeEnTranslations,
                    japaneseTranslationsOnly: japaneseTranslationsOnly,
                    prefixTag: prefixTag
                }).then(function(refDefs) {
                    refDefs.forEach(pushFound);
                    return found;
                });
            }
            return found;
        })
        .catch(function() { return found; });
}

function fetchWikipediaSummary(term, targetWord, wikiLang) {
    if (!term) return Promise.resolve("");
    var host = (wikiLang === "en") ? "en.wikipedia.org" : "ja.wikipedia.org";
    var wikiUrl = "https://" + host + "/api/rest_v1/page/summary/" + encodeURIComponent(term);
    return fetch(wikiUrl)
        .then(function(res) { return res.ok ? res.json() : null; })
        .then(function(summary) {
            if (summary && summary.extract && summary.type !== "disambiguation") {
                return cleanWikipediaSummary(summary.extract, targetWord, wikiLang);
            }
            return "";
        })
        .catch(function() { return ""; });
}

function isMatchingWikipediaTitle(articleTitle, keyword) {
    if (!articleTitle || !keyword) return false;
    if (/曖昧さ回避/.test(articleTitle)) return false;
    var baseTitle = String(articleTitle).replace(/\s*[（(][^）)]+[）)]\s*$/, "").trim();
    if (!baseTitle) return false;
    var normBase = katakanaToHiragana(normalizeLookupWord(baseTitle).toLowerCase());
    var normKw = katakanaToHiragana(normalizeLookupWord(keyword).toLowerCase());
    return normBase === normKw;
}

function searchJapaneseWikipediaSummary(keyword, targetWord) {
    if (!keyword || keyword.length < 2) return Promise.resolve("");
    var searchUrl = "https://ja.wikipedia.org/w/api.php?action=query&list=search&srsearch=" +
                    encodeURIComponent("intitle:\"" + keyword + "\"") + "&srlimit=5&format=json&origin=*";
    return fetch(searchUrl)
        .then(function(res) { return res.ok ? res.json() : null; })
        .then(function(sData) {
            if (!sData || !sData.query || !Array.isArray(sData.query.search)) return "";
            var items = sData.query.search;
            var bestTitle = "";
            for (var i = 0; i < items.length; i++) {
                var t = items[i].title || "";
                if (isMatchingWikipediaTitle(t, keyword)) {
                    bestTitle = t;
                    break;
                }
            }
            if (!bestTitle) return "";
            return fetchWikipediaSummary(bestTitle, targetWord, "ja");
        })
        .catch(function() { return ""; });
}

// en.wikipedia.org の言語間リンク (langlinks) から対応する日本語Wikipedia記事名を取得
function fetchJaTitleFromEnWikipediaLanglink(englishTerms) {
    if (!englishTerms || englishTerms.length === 0) return Promise.resolve("");
    var titlesParam = englishTerms.slice(0, 4).map(function(t) { return encodeURIComponent(t); }).join("|");
    var url = "https://en.wikipedia.org/w/api.php?action=query&prop=langlinks&lllang=ja&redirects=1&titles=" +
              titlesParam + "&format=json&origin=*";
    return fetch(url)
        .then(function(res) { return res.ok ? res.json() : null; })
        .then(function(data) {
            if (!data || !data.query || !data.query.pages) return "";
            var pages = data.query.pages;
            var pids = Object.keys(pages);
            for (var i = 0; i < pids.length; i++) {
                var p = pages[pids[i]];
                if (pids[i] !== "-1" && p && Array.isArray(p.langlinks) && p.langlinks[0] && p.langlinks[0]["*"]) {
                    return p.langlinks[0]["*"];
                }
            }
            return "";
        })
        .catch(function() { return ""; });
}

// ==================== Firebase AI Logic（Gemini Developer API / 無料枠）意味補完 ====================

function isLikelyNonsenseWord(word) {
    var s = normalizeLookupWord(word);
    if (!s) return true;
    // 記号・数字のみ（文字を含まない）
    if (!/[A-Za-z\u3040-\u309F\u30A0-\u30FF\u4E00-\u9FFF\u3400-\u4DBF々]/.test(s)) return true;
    // 同じ文字の3回以上の繰り返しのみ（例: あああ, aaaa）
    if (/^(.)\1{2,}$/.test(s)) return true;
    return false;
}

function isGeminiNonDefinitionMessage(str) {
    return /(?:意味のない|意味がありません|実在しない|存在しない(?:言葉|単語|語)|辞書に(?:載って|存在し|あり)ません|該当(?:なし|する意味)|判別できません|定義できません|ランダムな文字列|誤字(?:脱字)?の可能性)/.test(str || "");
}

function stripRedundantReadingPrefix(text, origWord) {
    var s = String(text || "").trim();
    if (!s || !origWord) return s;
    var normOrig = normalizeLookupWord(origWord);
    if (!normOrig || detectWordLanguage(normOrig) !== "ja" || hasKanjiChar(normOrig)) {
        return s;
    }
    var normOrigKana = katakanaToHiragana(normOrig).replace(/[\s・]/g, "");

    // 先頭の【よみ】形式をチェック（ひらがなのみ、または元語と同一カナの読みを除去）
    var bracketMatch = s.match(/^【([^】]{1,40})】\s*(.*)$/);
    if (bracketMatch) {
        var inner = bracketMatch[1].trim();
        var rest = bracketMatch[2].trim();
        var innerKana = katakanaToHiragana(inner).replace(/[\s・]/g, "");
        var isPureHiragana = /^[ぁ-んー・、,\/／\s]+$/.test(inner);
        if (isPureHiragana || (normOrigKana && innerKana === normOrigKana)) {
            return rest;
        }
    }

    // 先頭の（よみ） / (よみ) 形式のうち、元語と同一カナのもののみ除去（分野ラベルは保持）
    var parenMatch = s.match(/^[（(]([^）)]{1,40})[）)]\s*(.*)$/);
    if (parenMatch) {
        var pInner = parenMatch[1].trim();
        var pRest = parenMatch[2].trim();
        var pInnerKana = katakanaToHiragana(pInner).replace(/[\s・]/g, "");
        if (normOrigKana && pInnerKana === normOrigKana) {
            return pRest;
        }
    }

    return s;
}

function parseGeminiMeaningResponse(rawText, origWord) {
    var out = [];
    if (!rawText) return out;
    var text = String(rawText).trim();
    text = text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    function addItem(str) {
        if (typeof str !== "string") return;
        var s = str.replace(/^[-*・•\d]+[.)．、]\s*/, "").replace(/\s+/g, " ").trim();
        s = stripRedundantReadingPrefix(s, origWord);
        if (!s || s.length < 2 || isGeminiNonDefinitionMessage(s)) return;
        if (s.length > MEANING_MAX_DISPLAY_LEN) {
            s = s.slice(0, MEANING_MAX_DISPLAY_LEN - 1) + "…";
        }
        if (out.indexOf(s) === -1 && out.length < 3) {
            out.push(s);
        }
    }

    try {
        var parsed = JSON.parse(text);
        if (Array.isArray(parsed)) {
            parsed.forEach(addItem);
            return out;
        }
        if (parsed && Array.isArray(parsed.meanings)) {
            parsed.meanings.forEach(addItem);
            return out;
        }
    } catch (e) {}

    var lines = text.split("\n");
    for (var i = 0; i < lines.length; i++) {
        var l = lines[i].trim();
        if (!l || l === "[" || l === "]" || l === "{" || l === "}") continue;
        l = l.replace(/^["']|["'],?$/g, "").trim();
        addItem(l);
    }
    return out;
}

function hasFirebaseAiFallback() {
    return typeof window !== "undefined" && typeof window.generateWordMeaningWithFirebaseAI === "function";
}

function fetchWordMeaningFromGemini(word, lang) {
    if (!hasFirebaseAiFallback() || !word || isLikelyNonsenseWord(word)) return Promise.resolve([]);

    var isEn = (lang === "en");
    var jaReadingInstruction = hasKanjiChar(word)
        ? "漢字を含むため先頭に【よみ】を付けてください（例: \"【そご】 意見や計画、互いの認識などがかみ合わず、食い違いが生じること。\"）。"
        : isKatakanaLoanwordTarget(word)
            ? "カタカナ語のため、英語由来の外来語であれば読み仮名の代わりに先頭へ元の英単語を【英語表記】の形式で付けてください（例: \"【agenda】 会議で話し合うべき議題や検討課題、今後取り組むべき優先的な行動計画。\"）。英語由来でない日本語・他言語由来の語であれば【】は付けず意味の説明だけを書いてください。"
            : "先頭に【よみ】や読み仮名は付けず、意味の説明だけを書いてください。";
    var promptText = isEn
        ? ("英単語・英語表現「" + word + "」の日本語での意味を、1〜3個挙げてください。" +
           "すべての候補の先頭に、自然な英語発音や日本語で定着したカタカナ読みを【カタカナ】の形式で付けてください（例: my man → \"【マイメン】 ...\"）。" +
           "言葉の性質に応じて長さにメリハリをつけてください：" +
           "1) 具体的なモノ・生き物・固有名詞・事物の名称・単純な動作などは、20〜40文字の簡潔な1文・候補1個だけで終えてください（例: apple → [\"【アップル】 リンゴ。バラ科の落葉高木になる甘酸っぱい果実。\"]）。" +
           "2) 一般的な英単語・抽象語・ビジネス語などは、単なる一語の訳にとどめず核心とニュアンスが伝わる35〜65文字程度の1文に凝縮してください（「〜の場面で使われる」等の蛇足な2文目や、語源・神話・歴史などの雑学は書かない）。" +
           "3) スラング・慣用句・明確な転義（比喩）がある表現など、1文では元の意味と転じた意味・ニュアンスの両方が伝わらない場合のみ、1〜2文（60〜100文字目安）で説明してください（例: normie → [\"【ノーミー】 一般人、普通の人。ネットスラングとして、特定のオタク界隈やニッチな文化に属さない主流派の人をやや皮肉やユーモアを込めて指す。\"]）。" +
           "明確な多義語のみ2〜3個に分け、無理に候補を水増ししないでください。" +
           "実在しない造語・意味のないランダムな文字列・明らかな無意味な入力の場合は、推測せず必ず空配列 [] のみを返してください。" +
           "出力はJSONの文字列配列のみを返してください。")
        : ("日本語の言葉「" + word + "」の意味を、1〜3個挙げてください。" +
           jaReadingInstruction +
           "言葉の性質に応じて長さにメリハリをつけてください：" +
           "1) 具体的なモノ・生き物・固有名詞・事物の名称・単純な動作など補足が不要な語は、20〜40文字の簡潔な1文・候補1個だけで終えてください（例: 双子座 → [\"【ふたござ】 黄道十二星座の一つで、冬の夜空に見られる星座。\"]）。" +
           "2) 一般的な単語・熟語・カタカナ語は、単なる類義語の一言言い換え（例:『くいちがい。』だけ）は避けつつ、核心とニュアンスが過不足なく伝わる35〜65文字程度の1文に凝縮してください（「〜の場面で使われる」等の蛇足な2文目や、語源・神話・歴史などの百科事典的な雑学・豆知識は書かない）。" +
           "3) 慣用句・故事成語・古語・スラング・明確な転義（比喩）がある語など、1文では本来の意味と転じた意味の両方が伝わらない場合のみ、1〜2文（60〜100文字目安）で説明してください。" +
           "明確な多義語や文脈で意味が大きく分かれる場合のみ2〜3個に分け、無理に候補を水増ししないでください。" +
           "実在しない言葉・意味のないランダムな文字列・明らかな無意味な入力の場合は、推測せず必ず空配列 [] のみを返してください。" +
           "出力はJSONの文字列配列のみを返してください。");

    return Promise.resolve()
        .then(function() {
            return window.generateWordMeaningWithFirebaseAI(promptText);
        })
        .then(function(rawText) {
            return parseGeminiMeaningResponse(rawText, word);
        })
        .catch(function() { return []; });
}

function fetchWordMeaningCandidates(word) {
    var cleanW = normalizeLookupWord(word);
    if (!cleanW) return Promise.resolve([]);
    if (meaningCandidatesCache[cleanW]) {
        return Promise.resolve(meaningCandidatesCache[cleanW]);
    }

    var searchTerms = extractSearchTerms(cleanW);
    var lang = detectWordLanguage(searchTerms[0] || cleanW);
    var candidates = [];

    function addCandidate(text) {
        var cleaned = stripRedundantReadingPrefix(text, cleanW);
        if (cleaned && cleaned.length >= 2 && candidates.indexOf(cleaned) === -1 && candidates.length < 4) {
            candidates.push(cleaned);
        }
    }

    var aiPromise = hasFirebaseAiFallback()
        ? fetchWordMeaningFromGemini(cleanW, lang === "en" ? "en" : "ja").catch(function() { return []; })
        : Promise.resolve([]);

    return aiPromise.then(function(aiDefs) {
        if (Array.isArray(aiDefs) && aiDefs.length > 0) {
            aiDefs.forEach(function(d) { addCandidate(d); });
            if (candidates.length > 0) {
                return;
            }
        }

        // AIが利用不可・上限到達・エラー・空返却時のみ通常辞書（Wiktionary / Wikipedia）へフォールバック
        if (lang === "en") {
            var enLemmas = generateEnglishLemmaCandidates(searchTerms[0] || cleanW);
            var primaryEnTerm = searchTerms[0] || cleanW;

            // フォールバック第1段（並列）: 日本語版 Wiktionary 直接照会 ＋ 日本語版 Wikipedia 要約
            return Promise.all([
                fetchWiktionaryDefinitionsByTitles(searchTerms, "", cleanW, {
                    wikiLang: "ja",
                    targetLang: "en",
                    followRefs: true
                }).catch(function() { return []; }),
                fetchWikipediaSummary(primaryEnTerm, cleanW, "ja").catch(function() { return ""; })
            ]).then(function(round1) {
                var directDefs = Array.isArray(round1[0]) ? round1[0] : [];
                var jaWikiDef = round1[1] || "";

                directDefs.forEach(function(d) { addCandidate(d); });

                if (candidates.length >= 2) {
                    if (jaWikiDef && candidates.length < 3) {
                        addCandidate(jaWikiDef);
                    }
                    return;
                }

                // フォールバック第2段（並列）: Wiktionary原形・英語版Wiktionary日本語訳・英Wiki→日Wiki
                var enQueryTerms = searchTerms.slice(0, 3);
                if (candidates.length === 0) {
                    enLemmas.forEach(function(lm) {
                        pushUniqueTerm(enQueryTerms, lm, 6);
                    });
                }

                var jaLemmaPromise = (candidates.length === 0 && enLemmas.length > 0)
                    ? fetchWiktionaryDefinitionsByTitles(enLemmas, "", cleanW, {
                        wikiLang: "ja",
                        targetLang: "en",
                        followRefs: true
                    }).catch(function() { return []; })
                    : Promise.resolve([]);

                var enWiktPromise = fetchWiktionaryDefinitionsByTitles(enQueryTerms, "", cleanW, {
                    wikiLang: "en",
                    targetLang: "en",
                    followRefs: true,
                    japaneseTranslationsOnly: true
                }).catch(function() { return []; });

                var enWikiLanglinkPromise = !jaWikiDef
                    ? fetchJaTitleFromEnWikipediaLanglink(searchTerms).then(function(jaTitle) {
                        if (!jaTitle) return "";
                        return fetchWikipediaSummary(jaTitle, jaTitle, "ja").then(function(linkedDef) {
                            if (!linkedDef) return "";
                            var combined = "【" + jaTitle + "】 " + linkedDef.replace(/^【[^】]+】\s*/, "");
                            if (combined.length > MEANING_MAX_DISPLAY_LEN) {
                                combined = combined.slice(0, MEANING_MAX_DISPLAY_LEN - 1) + "…";
                            }
                            return combined;
                        });
                    }).catch(function() { return ""; })
                    : Promise.resolve("");

                return Promise.all([jaLemmaPromise, enWiktPromise, enWikiLanglinkPromise]).then(function(round2) {
                    var lemmaDefs = Array.isArray(round2[0]) ? round2[0] : [];
                    var enDefs = Array.isArray(round2[1]) ? round2[1] : [];
                    var linkedWikiDef = round2[2] || "";

                    lemmaDefs.forEach(function(d) { addCandidate(d); });
                    if (candidates.length < 2) {
                        enDefs.forEach(function(d) { addCandidate(d); });
                    }
                    if (jaWikiDef && candidates.length < 3) {
                        addCandidate(jaWikiDef);
                    } else if (linkedWikiDef && candidates.length < 2) {
                        addCandidate(linkedWikiDef);
                    }
                });
            });
        }

        // ==================== 日本語・その他（通常辞書フォールバック） ====================
        var primaryTerm = searchTerms[0] || cleanW;
        var jaBases = generateJapaneseBaseCandidates(primaryTerm);
        var jaWiktionaryCount = 0;

        // フォールバック第1段（並列）: 日本語版 Wiktionary 直接照会 ＋ 日本語版 Wikipedia 要約
        return Promise.all([
            fetchWiktionaryDefinitionsByTitles(searchTerms, "", cleanW, {
                wikiLang: "ja",
                targetLang: "ja",
                followRefs: true
            }).catch(function() { return []; }),
            fetchWikipediaSummary(primaryTerm, cleanW, "ja").catch(function() { return ""; })
        ]).then(function(round1) {
            var directDefs = Array.isArray(round1[0]) ? round1[0] : [];
            var primaryWikiDef = round1[1] || "";

            directDefs.forEach(function(d) { addCandidate(d); });
            jaWiktionaryCount = candidates.length;

            if (jaWiktionaryCount >= 2) {
                return;
            }

            // フォールバック第2段（並列）: Wiktionary再検索・Wikipedia補完
            var wiktFallbackPromise = (jaWiktionaryCount === 0)
                ? (function() {
                    var basePromise = (jaBases.length > 0)
                        ? fetchWiktionaryDefinitionsByTitles(jaBases, "", cleanW, {
                            wikiLang: "ja",
                            targetLang: "ja",
                            followRefs: true
                        }).catch(function() { return []; })
                        : Promise.resolve([]);

                    return basePromise.then(function(baseDefs) {
                        if (Array.isArray(baseDefs) && baseDefs.length > 0) {
                            return baseDefs;
                        }
                        if (!primaryTerm || primaryTerm.length < 2) return [];
                        var wiktSearchUrl = "https://ja.wiktionary.org/w/api.php?action=query&list=search&srsearch=" +
                                            encodeURIComponent("\"" + primaryTerm + "\"") + "&srlimit=8&format=json&origin=*";
                        return fetch(wiktSearchUrl)
                            .then(function(res) { return res.ok ? res.json() : null; })
                            .then(function(sData) {
                                if (sData && sData.query && sData.query.search && sData.query.search.length > 0) {
                                    var hitTitles = [];
                                    sData.query.search.forEach(function(item) {
                                        if (item.title && searchTerms.indexOf(item.title) === -1) {
                                            hitTitles.push(item.title);
                                        }
                                    });
                                    if (hitTitles.length > 0) {
                                        return fetchWiktionaryDefinitionsByTitles(hitTitles, primaryTerm, cleanW, {
                                            wikiLang: "ja",
                                            targetLang: "ja",
                                            followRefs: true
                                        }).catch(function() { return []; });
                                    }
                                }
                                return [];
                            })
                            .catch(function() { return []; });
                    });
                })()
                : Promise.resolve([]);

            var wikiFallbackPromise = !primaryWikiDef
                ? (function() {
                    var altTerms = [];
                    if (searchTerms[1]) pushUniqueTerm(altTerms, searchTerms[1], 2);
                    if (jaBases[0] && altTerms.indexOf(jaBases[0]) === -1 && jaBases[0] !== primaryTerm) {
                        pushUniqueTerm(altTerms, jaBases[0], 2);
                    }
                    var altPromise = (altTerms.length > 0)
                        ? Promise.all(altTerms.map(function(t) {
                            return fetchWikipediaSummary(t, cleanW, "ja").catch(function() { return ""; });
                        })).then(function(resList) {
                            for (var i = 0; i < resList.length; i++) {
                                if (resList[i]) return resList[i];
                            }
                            return "";
                        })
                        : Promise.resolve("");

                    return altPromise.then(function(altDef) {
                        if (altDef) return altDef;
                        return searchJapaneseWikipediaSummary(primaryTerm, cleanW).catch(function() { return ""; });
                    });
                })()
                : Promise.resolve("");

            return Promise.all([wiktFallbackPromise, wikiFallbackPromise]).then(function(round2) {
                var wiktFallbackDefs = Array.isArray(round2[0]) ? round2[0] : [];
                var fallbackWikiDef = round2[1] || "";

                wiktFallbackDefs.forEach(function(d) { addCandidate(d); });
                var wikiDef = primaryWikiDef || fallbackWikiDef;
                if (wikiDef && candidates.length < 2) {
                    addCandidate(wikiDef);
                }
            });
        });
    }).then(function() {
        if (candidates.length > 0) {
            meaningCandidatesCache[cleanW] = candidates;
        }
        return candidates;
    });
}
