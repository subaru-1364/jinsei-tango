// ==================== データモデル(v2 JSON)・ローカル保存・Firebase同期 (storage.js) ====================

const LOCAL_STORAGE_V2_KEY = "kuji_data_v2";

let fbAuth = null;
let fbDb = null;
let currentUser = null;
let activeDbRef = null;
let cloudSaveTimer = null;
let cloudStateCache = null; // { isV2: boolean, booksJson: {}, wordsJson: {} }

// ==================== ID生成・正規化ヘルパー ====================

function sanitizeEntityId(rawId, fallbackPrefix) {
    var prefix = fallbackPrefix || "item";
    var cleaned = String(rawId || "")
        .trim()
        .replace(/[^A-Za-z0-9_-]/g, "_")
        .replace(/^_+|_+$/g, "");
    if (!cleaned) {
        cleaned = prefix + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
    }
    return cleaned.slice(0, MAX_ENTITY_ID_LENGTH);
}

function generateBookId(isbn) {
    if (isbn) {
        return sanitizeEntityId("book_" + isbn, "book");
    }
    return "book_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 6);
}

// 旧テキストデータ移行時に複数端末間で同一単語が同じIDになる決定論的ID
function generateDeterministicWordId(word) {
    var norm = normalizeWordKey(word);
    var h1 = 0x811c9dc5;
    var h2 = 5381;
    for (var i = 0; i < norm.length; i++) {
        var c = norm.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 0x01000193);
        h2 = ((h2 << 5) + h2) ^ c;
    }
    var hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
    var hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
    return "w_m" + hex1 + hex2;
}

function generateNewWordId() {
    return "w_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 7);
}

function getNextWordOrder() {
    var maxOrder = 0;
    for (var i = 0; i < wordList.length; i++) {
        var ord = typeof wordList[i].order === "number" ? wordList[i].order : 0;
        if (ord > maxOrder) maxOrder = ord;
    }
    return maxOrder + 10;
}

function sanitizeBookCoverField(rawCover) {
    var raw = String(rawCover || "").trim();
    if (!raw) return "";
    if (/^#([0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(raw) || /^color:/i.test(raw)) {
        return raw.replace(/^color:/i, "").trim().slice(0, MAX_BOOK_COVER_LENGTH);
    }
    var safe = sanitizeCoverUrl(raw);
    return safe.length <= MAX_BOOK_COVER_LENGTH ? safe : "";
}

function normalizeBookRecord(raw, fallbackIdx) {
    if (!raw || typeof raw !== "object") return null;
    var title = (String(raw.title || "").trim() || "無題のグループ").slice(0, MAX_BOOK_TITLE_LENGTH);
    var isbn = String(raw.isbn || "").trim().slice(0, MAX_ISBN_LENGTH);
    var id = sanitizeEntityId(raw.id || (isbn ? ("book_" + isbn) : ""), "book");
    var cover = sanitizeBookCoverField(raw.cover);
    if (cover) {
        bookCoverCache[id] = cover;
        if (isbn) bookCoverCache[isbn] = cover;
    }
    return {
        id: id,
        isbn: isbn,
        title: title,
        author: String(raw.author || "").trim().slice(0, MAX_BOOK_AUTHOR_LENGTH),
        cover: cover,
        pinned: Boolean(raw.pinned),
        archived: Boolean(raw.archived),
        order: typeof raw.order === "number" ? raw.order : (fallbackIdx * 10),
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0
    };
}

function normalizeWordRecord(raw, fallbackIdx) {
    if (!raw || typeof raw !== "object") return null;
    var word = String(raw.word || "").trim().slice(0, MAX_WORD_LENGTH);
    if (!word) return null;
    var meaning = cleanMeaning(raw.meaning).slice(0, MAX_MEANING_LENGTH);
    var isAuto = Boolean(raw.isAutoMeaning || raw.isAuto);
    var noMeaning = Boolean(raw.noMeaningNeeded || raw.known);
    if (meaning) {
        noMeaning = false;
    } else {
        isAuto = false;
    }
    return {
        id: sanitizeEntityId(raw.id || generateDeterministicWordId(word), "w"),
        word: word,
        meaning: meaning,
        bookId: raw.bookId ? sanitizeEntityId(raw.bookId, "book") : "uncategorized",
        isAutoMeaning: isAuto,
        noMeaningNeeded: noMeaning,
        order: typeof raw.order === "number" ? raw.order : ((fallbackIdx + 1) * 10),
        createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0
    };
}

// ==================== 参照・検索・重複排除ヘルパー ====================

function getBookById(bookId) {
    if (!bookId || bookId === "uncategorized" || bookId === "all_books") return null;
    for (var i = 0; i < bookList.length; i++) {
        if (bookList[i].id === bookId) return bookList[i];
    }
    return null;
}

function getBookTitleById(bookId) {
    if (!bookId || bookId === "uncategorized") return "未分類";
    if (bookId === "all_books") return "すべて";
    var b = getBookById(bookId);
    return b ? b.title : "未分類";
}

function getSourceTagText(bookId) {
    if (!bookId || bookId === "uncategorized") return "";
    var b = getBookById(bookId);
    return b ? b.title : "";
}

function getEffectiveBookIdForEdit() {
    if (currentBookTab === "all_books") return "uncategorized";
    return getBookById(currentBookTab) ? currentBookTab : "uncategorized";
}

// アプリ全体（すべての本）で単語がすでに登録されているかチェック
function findExistingWordLocation(targetWord, excludeWordId) {
    var cleanTarget = normalizeWordKey(targetWord);
    if (!cleanTarget) return null;

    for (var i = 0; i < wordList.length; i++) {
        var item = wordList[i];
        if (excludeWordId && item.id === excludeWordId) continue;
        if (normalizeWordKey(item.word) === cleanTarget) {
            return {
                id: item.id,
                bookId: item.bookId,
                bookTitle: getBookTitleById(item.bookId),
                item: item
            };
        }
    }
    return null;
}

// 本棚の整合性補正＋重複単語のクリーンアップ（意味あり・書籍所属を優先保持）
function deduplicateDataInPlace() {
    var changed = false;

    // 1. 本の重複ID排除と順序整理
    var validBookMap = Object.create(null);
    var uniqueBooks = [];
    for (var bIdx = 0; bIdx < bookList.length; bIdx++) {
        var b = bookList[bIdx];
        if (!b || !b.id) continue;
        if (validBookMap[b.id]) {
            changed = true;
            continue;
        }
        validBookMap[b.id] = b;
        uniqueBooks.push(b);
    }
    bookList = uniqueBooks;

    // 2. 存在しないbookIdを持つ単語を未分類に保護＋単語重複排除
    var seenByNorm = Object.create(null);
    var usedWordIds = Object.create(null);

    for (var i = 0; i < wordList.length; i++) {
        var w = wordList[i];
        if (!w || !w.word) {
            changed = true;
            continue;
        }
        if (w.bookId !== "uncategorized" && !validBookMap[w.bookId]) {
            w.bookId = "uncategorized";
            changed = true;
        }

        var norm = normalizeWordKey(w.word);
        if (!norm) {
            changed = true;
            continue;
        }

        var hasInfo = Boolean((w.meaning && w.meaning.trim() !== "") || w.noMeaningNeeded);
        var inBook = (w.bookId !== "uncategorized");

        if (!seenByNorm[norm]) {
            seenByNorm[norm] = { item: w, hasInfo: hasInfo, inBook: inBook };
        } else {
            changed = true;
            var prev = seenByNorm[norm];
            if (!prev.hasInfo && hasInfo) {
                seenByNorm[norm] = { item: w, hasInfo: hasInfo, inBook: inBook };
            } else if (prev.hasInfo === hasInfo && !prev.inBook && inBook) {
                seenByNorm[norm] = { item: w, hasInfo: hasInfo, inBook: inBook };
            }
        }
    }

    var dedupedWords = [];
    Object.keys(seenByNorm).forEach(function(norm) {
        var item = seenByNorm[norm].item;
        if (usedWordIds[item.id]) {
            item.id = generateNewWordId();
            changed = true;
        }
        usedWordIds[item.id] = true;
        dedupedWords.push(item);
    });

    dedupedWords.sort(function(a, b) {
        return (a.order || 0) - (b.order || 0);
    });

    wordList = dedupedWords;

    // 3. 選択中タブが存在しない場合は "all_books" に戻す
    if (currentBookTab !== "all_books" && currentBookTab !== "uncategorized" && !validBookMap[currentBookTab]) {
        currentBookTab = "all_books";
        sessionStorage.setItem("kuji_book_tab", currentBookTab);
    }

    return changed;
}

// 既存リストを一度だけ「新しい順（先頭が最新）」へ並べ替える
function migrateBookListToNewestFirstOnce() {
    var flagKey = "kuji_books_newest_migrated_v1";
    try {
        if (localStorage.getItem(flagKey) === "1") return false;
    } catch (e) {
        return false;
    }

    if (bookList.length <= 1) {
        try { localStorage.setItem(flagKey, "1"); } catch (e) {}
        return false;
    }

    var indexed = bookList.map(function(b, idx) {
        return { book: b, idx: idx };
    });
    indexed.sort(function(a, b) {
        var ca = typeof a.book.createdAt === "number" ? a.book.createdAt : 0;
        var cb = typeof b.book.createdAt === "number" ? b.book.createdAt : 0;
        if (cb !== ca) return cb - ca;
        return b.idx - a.idx;
    });
    bookList = indexed.map(function(entry, i) {
        entry.book.order = i * 10;
        return entry.book;
    });

    try { localStorage.setItem(flagKey, "1"); } catch (e) {}
    return true;
}

// ==================== 旧形式(v1テキスト・チャンク)からのマイグレーション ====================

function isLegacyKnownMarker(str) {
    if (!str) return false;
    var s = str.trim();
    return s === "✓" || s === "✔" || s === "済" || s === "（意味不要）";
}

function loadLegacyLocalText() {
    var countStr = localStorage.getItem("kuji_chunk_count");
    if (countStr !== null) {
        var n = parseInt(countStr, 10) || 0;
        var parts = [];
        for (var i = 0; i < n; i++) {
            parts.push(localStorage.getItem("kuji_chunk_" + i) || "");
        }
        var joined = parts.join("\n").trim();
        if (joined) return joined;
    }

    var bulk = localStorage.getItem("kuji_bulk_text");
    if (bulk && bulk.trim()) return bulk.trim();

    var items = localStorage.getItem("kuji_items");
    if (items && items.trim()) return items.trim();

    var oldV2 = localStorage.getItem("kuji_words_v2");
    if (oldV2) {
        try {
            var parsed = JSON.parse(oldV2);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return parsed.map(function(it) {
                    var cm = cleanMeaning(it.meaning);
                    return cm ? (it.word + " : " + cm) : it.word;
                }).join("\n");
            }
        } catch (e) {}
    }

    return "";
}

function clearLegacyLocalKeys() {
    var oldCount = parseInt(localStorage.getItem("kuji_chunk_count") || "0", 10) || 0;
    for (var i = 0; i < oldCount + 5; i++) {
        localStorage.removeItem("kuji_chunk_" + i);
    }
    localStorage.removeItem("kuji_chunk_count");
    localStorage.removeItem("kuji_bulk_text");
    localStorage.removeItem("kuji_items");
    localStorage.removeItem("kuji_words_v2");
}

function assembleLegacyCloudText(data) {
    if (!data) return "";
    if (data.chunks && typeof data.chunks === "object") {
        var n = typeof data.chunkCount === "number" ? data.chunkCount : Object.keys(data.chunks).length;
        var parts = [];
        for (var i = 0; i < n; i++) {
            var k = "c" + String(i).padStart(4, "0");
            if (typeof data.chunks[k] === "string") {
                parts.push(data.chunks[k]);
            }
        }
        return parts.join("\n");
    }
    if (typeof data.bulkText === "string") {
        return data.bulkText;
    }
    return "";
}

function parseLegacyBulkTextToV2(text) {
    var cleanedText = String(text || "")
        .replace(/[:：\t]\s*（意味は未登録です[^）]*）/g, "")
        .replace(/[:：\t]\s*（意味未設定）/g, "")
        .replace(/[:：\t]\s*\(意味未設定\)/g, "");

    var lines = cleanedText.split("\n");
    var parsedBooks = [];
    var seenBookIds = Object.create(null);
    var parsedWords = [];
    var activeBookId = "uncategorized";
    var wordSeq = 0;

    for (var idx = 0; idx < lines.length; idx++) {
        var trimmed = lines[idx].trim();
        if (!trimmed) continue;

        // 旧書籍セクションヘッダー: # [BOOK:id|isbn|title|author|cover]
        var bookMatch = trimmed.match(/^#\s*\[BOOK:([^\]]+)\]\s*$/);
        if (bookMatch) {
            var parts = bookMatch[1].split("|");
            var rawId = (parts[0] || "").trim() || ("book_" + idx);
            var bId = sanitizeEntityId(rawId, "book");
            var bIsbn = (parts[1] || "").trim();
            var bTitle = (parts[2] || "").trim() || "無題のグループ";
            var bAuthor = (parts[3] || "").trim();
            var bCover = sanitizeBookCoverField(parts[4] || "");

            if (!seenBookIds[bId]) {
                seenBookIds[bId] = true;
                if (bCover) {
                    bookCoverCache[bId] = bCover;
                    if (bIsbn) bookCoverCache[bIsbn] = bCover;
                }
                var normBook = normalizeBookRecord({
                    id: bId,
                    isbn: bIsbn,
                    title: bTitle,
                    author: bAuthor,
                    cover: bCover,
                    pinned: false,
                    archived: false,
                    order: parsedBooks.length * 10,
                    createdAt: 0
                }, parsedBooks.length);
                if (normBook) {
                    parsedBooks.push(normBook);
                }
            }
            activeBookId = bId;
            continue;
        }

        var word = trimmed;
        var meaning = "";
        var noMeaningNeeded = false;
        var isAutoMeaning = false;

        var m = trimmed.match(/^([^:：\t]+)[:：\t](.*)$/);
        if (m) {
            word = m[1].trim();
            var rawRight = m[2].trim();
            if (isLegacyKnownMarker(rawRight)) {
                meaning = "";
                noMeaningNeeded = true;
            } else if (rawRight.indexOf("[自動]") === 0) {
                isAutoMeaning = true;
                meaning = cleanMeaning(rawRight.replace(/^\[自動\]\s*/, ""));
                if (!meaning) isAutoMeaning = false;
            } else {
                meaning = cleanMeaning(rawRight);
            }
        }

        if (!word) continue;
        wordSeq++;
        var normWord = normalizeWordRecord({
            id: generateDeterministicWordId(word),
            word: word,
            meaning: meaning,
            bookId: activeBookId,
            isAutoMeaning: isAutoMeaning,
            noMeaningNeeded: noMeaningNeeded,
            order: wordSeq * 10,
            createdAt: 0
        }, wordSeq - 1);
        if (normWord) {
            parsedWords.push(normWord);
        }
    }

    return {
        books: parsedBooks,
        words: parsedWords
    };
}

// ==================== LocalStorage 読み書き (v2 JSON) ====================

function loadLocalData() {
    var rawV2 = localStorage.getItem(LOCAL_STORAGE_V2_KEY);
    if (rawV2) {
        try {
            var parsed = JSON.parse(rawV2);
            if (parsed && parsed.version === DATA_SCHEMA_VERSION) {
                var rawBooks = Array.isArray(parsed.books) ? parsed.books : [];
                var rawWords = Array.isArray(parsed.words) ? parsed.words : [];

                bookList = rawBooks.map(normalizeBookRecord).filter(Boolean);
                bookList.sort(function(a, b) { return (a.order || 0) - (b.order || 0); });

                wordList = rawWords.map(normalizeWordRecord).filter(Boolean);
                wordList.sort(function(a, b) { return (a.order || 0) - (b.order || 0); });

                var didDeduplicate = deduplicateDataInPlace();
                if (didDeduplicate) {
                    var existingTs = Number(localStorage.getItem("kuji_updated_at") || parsed.updatedAt || 0);
                    storeLocalData(existingTs, false);
                }
                return;
            }
        } catch (e) {
            console.error("Failed to parse kuji_data_v2:", e);
        }
    }

    // v2データが存在しない場合：旧テキスト形式からの自動移行を実行
    var legacyText = loadLegacyLocalText();
    if (legacyText) {
        var migrated = parseLegacyBulkTextToV2(legacyText);
        bookList = migrated.books;
        wordList = migrated.words;
        deduplicateDataInPlace();

        // 既存の更新タイムスタンプと未同期フラグをそのまま引き継ぐ（古い端末がクラウドを上書きするのを防止）
        var prevUpdatedAt = Number(localStorage.getItem("kuji_updated_at") || 0);
        var wasPending = (localStorage.getItem("kuji_pending_sync") === "1");
        storeLocalData(prevUpdatedAt, wasPending);
        clearLegacyLocalKeys();
    } else {
        bookList = [];
        wordList = [];
    }
}

function getLocalDataOwnerUid() {
    try {
        var rawV2 = localStorage.getItem(LOCAL_STORAGE_V2_KEY);
        if (rawV2) {
            var parsed = JSON.parse(rawV2);
            if (parsed && typeof parsed.uid === "string" && parsed.uid) {
                return parsed.uid;
            }
        }
        return localStorage.getItem("kuji_last_uid") || "";
    } catch (e) {
        return "";
    }
}

function storeLocalData(updatedAt, markPending) {
    // bookList の並び順を order フィールドに同期
    for (var i = 0; i < bookList.length; i++) {
        bookList[i].order = i * 10;
    }

    var ownerUid = "";
    try {
        ownerUid = (currentUser && currentUser.uid) ? currentUser.uid : (localStorage.getItem("kuji_last_uid") || "");
    } catch (e) {}

    var ts = typeof updatedAt === "number" ? updatedAt : Date.now();
    var payload = {
        version: DATA_SCHEMA_VERSION,
        uid: ownerUid,
        updatedAt: ts,
        books: bookList,
        words: wordList
    };

    try {
        localStorage.setItem(LOCAL_STORAGE_V2_KEY, JSON.stringify(payload));
        if (ownerUid) {
            localStorage.setItem("kuji_last_uid", ownerUid);
        }
        if (ts > 0) {
            localStorage.setItem("kuji_updated_at", String(ts));
        }
        if (markPending) {
            localStorage.setItem("kuji_pending_sync", "1");
        }
    } catch (e) {
        console.error("LocalStorage write error:", e);
    }
}

// ローカル保存＋クラウド差分同期の一括実行
function saveAllData(debounceCloud) {
    deduplicateDataInPlace();
    var lastCloudTs = (cloudStateCache && typeof cloudStateCache.lastClientUpdatedAt === "number")
        ? cloudStateCache.lastClientUpdatedAt
        : 0;
    var now = Math.max(Date.now(), lastCloudTs);
    storeLocalData(now, true);

    if (currentUser && fbDb && cloudStateCache) {
        if (typeof navigator !== "undefined" && navigator.onLine === false) {
            updateSyncStatus("未同期（オフライン）", false);
            updateSyncWarningBanner(true, "オフラインのため端末にのみ保存しました（ネット復帰で自動同期します）");
            return;
        }
        updateSyncStatus("同期中...", true);
        if (cloudSaveTimer) clearTimeout(cloudSaveTimer);
        var delay = debounceCloud ? 180 : 0;
        cloudSaveTimer = setTimeout(function() {
            pushLocalToCloud(now);
        }, delay);
    }
}

// ==================== Firebase シリアライズ・差分同期 ====================

function toCloudBookRecord(book, idx) {
    return {
        id: String(book.id || "").slice(0, MAX_ENTITY_ID_LENGTH),
        isbn: String(book.isbn || "").slice(0, MAX_ISBN_LENGTH),
        title: String(book.title || "無題のグループ").slice(0, MAX_BOOK_TITLE_LENGTH),
        author: String(book.author || "").slice(0, MAX_BOOK_AUTHOR_LENGTH),
        cover: String(book.cover || "").slice(0, MAX_BOOK_COVER_LENGTH),
        pinned: Boolean(book.pinned),
        archived: Boolean(book.archived),
        order: idx * 10,
        createdAt: book.createdAt || 0
    };
}

function toCloudWordRecord(item) {
    return {
        id: String(item.id || "").slice(0, MAX_ENTITY_ID_LENGTH),
        word: String(item.word || "").slice(0, MAX_WORD_LENGTH),
        meaning: String(item.meaning || "").slice(0, MAX_MEANING_LENGTH),
        bookId: String(item.bookId || "uncategorized").slice(0, MAX_ENTITY_ID_LENGTH),
        isAuto: Boolean(item.isAutoMeaning),
        known: Boolean(item.noMeaningNeeded),
        order: typeof item.order === "number" ? item.order : 0,
        createdAt: item.createdAt || 0
    };
}

function parseCloudSnapshotToV2(data) {
    if (!data || typeof data !== "object") {
        return { isV2: false, books: [], words: [], booksJson: {}, wordsJson: {} };
    }

    if (data.version === DATA_SCHEMA_VERSION) {
        var rawBooksObj = (data.books && typeof data.books === "object") ? data.books : {};
        var rawWordsObj = (data.words && typeof data.words === "object") ? data.words : {};
        var booksJson = {};
        var wordsJson = {};

        var bArr = Object.keys(rawBooksObj).map(function(k, idx) {
            var item = rawBooksObj[k];
            if (item && typeof item === "object") {
                var norm = normalizeBookRecord(Object.assign({ id: k }, item), idx);
                if (norm) {
                    booksJson[norm.id] = JSON.stringify(toCloudBookRecord(norm, 0)).replace(/"order":0/, '"order":' + norm.order);
                }
                return norm;
            }
            return null;
        }).filter(Boolean);

        bArr.sort(function(a, b) { return (a.order || 0) - (b.order || 0); });
        // ソート後の正規化JSONをキャッシュに記録
        booksJson = {};
        bArr.forEach(function(b, idx) {
            b.order = idx * 10;
            booksJson[b.id] = JSON.stringify(toCloudBookRecord(b, idx));
        });

        var wArr = Object.keys(rawWordsObj).map(function(k, idx) {
            var item = rawWordsObj[k];
            if (item && typeof item === "object") {
                var norm = normalizeWordRecord(Object.assign({ id: k }, item), idx);
                if (norm) {
                    wordsJson[norm.id] = JSON.stringify(toCloudWordRecord(norm));
                }
                return norm;
            }
            return null;
        }).filter(Boolean);

        wArr.sort(function(a, b) { return (a.order || 0) - (b.order || 0); });

        return {
            isV2: true,
            books: bArr,
            words: wArr,
            booksJson: booksJson,
            wordsJson: wordsJson
        };
    }

    // クラウド側がまだ旧形式（v1 chunks / bulkText）の場合
    var legacyCloudText = assembleLegacyCloudText(data);
    var migrated = parseLegacyBulkTextToV2(legacyCloudText);
    return {
        isV2: false,
        books: migrated.books,
        words: migrated.words,
        booksJson: {},
        wordsJson: {}
    };
}

function isDataEqual(booksA, wordsA, booksB, wordsB) {
    if (booksA.length !== booksB.length || wordsA.length !== wordsB.length) return false;
    for (var i = 0; i < booksA.length; i++) {
        var ba = booksA[i], bb = booksB[i];
        if (ba.id !== bb.id || ba.title !== bb.title || ba.author !== bb.author || ba.isbn !== bb.isbn || ba.cover !== bb.cover || Boolean(ba.pinned) !== Boolean(bb.pinned) || Boolean(ba.archived) !== Boolean(bb.archived)) {
            return false;
        }
    }
    for (var j = 0; j < wordsA.length; j++) {
        var wa = wordsA[j], wb = wordsB[j];
        if (
            wa.id !== wb.id ||
            wa.word !== wb.word ||
            wa.meaning !== wb.meaning ||
            wa.bookId !== wb.bookId ||
            Boolean(wa.isAutoMeaning) !== Boolean(wb.isAutoMeaning) ||
            Boolean(wa.noMeaningNeeded) !== Boolean(wb.noMeaningNeeded)
        ) {
            return false;
        }
    }
    return true;
}

// 変更があった書籍・単語キーのみをピンポイント送信（通信量を最小化）
function pushLocalToCloud(clientTime) {
    if (!currentUser || !fbDb) return Promise.resolve();

    var lastCloudTs = (cloudStateCache && typeof cloudStateCache.lastClientUpdatedAt === "number")
        ? cloudStateCache.lastClientUpdatedAt
        : 0;
    var ts = Math.max(clientTime || Date.now(), lastCloudTs);
    var currentBooksMap = {};
    var currentBooksJson = {};
    bookList.forEach(function(b, idx) {
        var rec = toCloudBookRecord(b, idx);
        currentBooksMap[b.id] = rec;
        currentBooksJson[b.id] = JSON.stringify(rec);
    });

    var currentWordsMap = {};
    var currentWordsJson = {};
    wordList.forEach(function(w) {
        var rec = toCloudWordRecord(w);
        currentWordsMap[w.id] = rec;
        currentWordsJson[w.id] = JSON.stringify(rec);
    });

    var updates = {
        version: DATA_SCHEMA_VERSION,
        clientUpdatedAt: ts,
        updatedAt: firebase.database.ServerValue.TIMESTAMP
    };

    if (!cloudStateCache || !cloudStateCache.isV2) {
        // 初回または旧v1からv2へのクラウド移行時：全体構造を書き込み、旧フィールドをクリーンアップ
        updates.books = Object.keys(currentBooksMap).length > 0 ? currentBooksMap : null;
        updates.words = Object.keys(currentWordsMap).length > 0 ? currentWordsMap : null;
        updates.chunks = null;
        updates.chunkCount = null;
        updates.bulkText = null;
    } else {
        // v2差分更新：追加・変更されたキーのみ送信し、削除されたキーのみ null 指定
        Object.keys(currentBooksMap).forEach(function(id) {
            if (cloudStateCache.booksJson[id] !== currentBooksJson[id]) {
                updates["books/" + id] = currentBooksMap[id];
            }
        });
        Object.keys(cloudStateCache.booksJson).forEach(function(oldId) {
            if (!currentBooksMap[oldId]) {
                updates["books/" + oldId] = null;
            }
        });

        Object.keys(currentWordsMap).forEach(function(id) {
            if (cloudStateCache.wordsJson[id] !== currentWordsJson[id]) {
                updates["words/" + id] = currentWordsMap[id];
            }
        });
        Object.keys(cloudStateCache.wordsJson).forEach(function(oldId) {
            if (!currentWordsMap[oldId]) {
                updates["words/" + oldId] = null;
            }
        });
    }

    return fbDb.ref("users/" + currentUser.uid).update(updates).then(function() {
        cloudStateCache = {
            isV2: true,
            booksJson: currentBooksJson,
            wordsJson: currentWordsJson,
            lastClientUpdatedAt: ts
        };
        try {
            localStorage.setItem("kuji_last_synced_cloud_at", String(ts));
        } catch (e) {}
        if (Number(localStorage.getItem("kuji_updated_at") || 0) <= ts) {
            localStorage.removeItem("kuji_pending_sync");
        }
        updateSyncStatus("同期済み", true);
        updateSyncWarningBanner(false);
    }).catch(function(err) {
        console.error("Cloud save error:", err);
        updateSyncStatus("同期エラー", false);
        updateSyncWarningBanner(true, "クラウドに保存できていません（この端末には保存済み）");
    });
}

function updateSyncWarningBanner(show, message) {
    var banner = document.getElementById("sync-warning-banner");
    var msgEl = document.getElementById("sync-warning-message");
    var retryBtn = document.getElementById("sync-retry-btn");
    if (!banner) return;

    if (show) {
        if (msgEl && message) {
            msgEl.textContent = message;
        }
        if (retryBtn) {
            retryBtn.disabled = false;
            retryBtn.textContent = "今すぐ再同期";
        }
        banner.style.display = "flex";
    } else {
        banner.style.display = "none";
    }
}

function retryCloudSyncManually() {
    var retryBtn = document.getElementById("sync-retry-btn");
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
        updateSyncWarningBanner(true, "インターネットに接続されていません。通信復帰後に再度お試しください（端末には保存済み）");
        return;
    }
    if (!currentUser || !fbDb) {
        updateSyncWarningBanner(true, "ログイン状態を確認できません。ページを再読み込みしてください（端末には保存済み）");
        return;
    }
    if (retryBtn) {
        retryBtn.disabled = true;
        retryBtn.textContent = "同期中...";
    }
    if (!cloudStateCache) {
        startCloudSync(currentUser);
        return;
    }
    var localUpdatedAt = 0;
    try {
        localUpdatedAt = Number(localStorage.getItem("kuji_updated_at") || 0);
    } catch (e) {}
    updateSyncStatus("再同期中...", true);
    pushLocalToCloud(localUpdatedAt || Date.now());
}

// オンライン復帰・PWAバックグラウンド復帰時に未同期データを自動再送信
function flushPendingCloudSync(forceIfTimerOnly) {
    if (!currentUser || !fbDb || !cloudStateCache) return;
    if (getLocalDataOwnerUid() !== currentUser.uid) return;

    var hasTimer = Boolean(cloudSaveTimer);
    var hasPending = false;
    try {
        hasPending = (localStorage.getItem("kuji_pending_sync") === "1");
    } catch (e) {}

    if (forceIfTimerOnly && !hasTimer) return;
    if (!hasTimer && !hasPending) return;

    if (cloudSaveTimer) {
        clearTimeout(cloudSaveTimer);
        cloudSaveTimer = null;
    }

    var localUpdatedAt = 0;
    try {
        localUpdatedAt = Number(localStorage.getItem("kuji_updated_at") || 0);
    } catch (e) {}
    updateSyncStatus("再同期中...", true);
    pushLocalToCloud(localUpdatedAt || Date.now());
}

var hasRegisteredSyncLifecycleListeners = false;
function registerSyncLifecycleListeners() {
    if (hasRegisteredSyncLifecycleListeners) return;
    hasRegisteredSyncLifecycleListeners = true;

    window.addEventListener("online", function() {
        flushPendingCloudSync(false);
    });
    window.addEventListener("offline", function() {
        try {
            if (currentUser && localStorage.getItem("kuji_pending_sync") === "1") {
                updateSyncStatus("未同期（オフライン）", false);
                updateSyncWarningBanner(true, "オフラインのため端末にのみ保存されています（ネット復帰で自動同期します）");
            }
        } catch (e) {}
    });
    window.addEventListener("pageshow", function() {
        flushPendingCloudSync(false);
    });
    document.addEventListener("visibilitychange", function() {
        if (document.visibilityState === "visible") {
            flushPendingCloudSync(false);
        } else if (document.visibilityState === "hidden") {
            // iPhone PWA等でアプリを閉じる直前にデバウンス待ちの送信があれば即座に開始
            flushPendingCloudSync(true);
        }
    });
}

// ==================== Firebase 認証・リアルタイム同期監視 ====================

let isPopupAuthInProgress = false;

function setAuthPendingState() {
    var nowStr = String(Date.now());
    try {
        sessionStorage.setItem("kuji_auth_pending", nowStr);
        localStorage.setItem("kuji_auth_pending", nowStr);
    } catch (e) {}
    if (document.documentElement) {
        document.documentElement.classList.add("auth-hint-pending");
    }
}

function isAuthPendingState() {
    try {
        var val = sessionStorage.getItem("kuji_auth_pending") || localStorage.getItem("kuji_auth_pending") || "";
        if (!val) {
            return sessionStorage.getItem("kuji_redirect_login") === "1";
        }
        if (val === "1") return true;
        var ts = Number(val);
        if (ts > 0 && (Date.now() - ts) < 60000) {
            return true;
        }
        clearAuthPending();
        return false;
    } catch (e) {
        return false;
    }
}

function clearAuthPending() {
    try {
        localStorage.removeItem("kuji_auth_pending");
        sessionStorage.removeItem("kuji_auth_pending");
        sessionStorage.removeItem("kuji_redirect_login");
    } catch (e) {}
    if (document.documentElement) {
        document.documentElement.classList.remove("auth-hint-pending");
        document.documentElement.classList.remove("auth-hint-redirecting");
    }
}

// ユーザー固有のローカルデータ（単語・本棚・同期状態）の完全消去
function clearLocalUserData() {
    if (cloudSaveTimer) {
        clearTimeout(cloudSaveTimer);
        cloudSaveTimer = null;
    }
    bookList = [];
    wordList = [];
    bookCoverCache = Object.create(null);
    meaningCandidatesCache = Object.create(null);
    candidateCycleIndex = Object.create(null);
    cloudStateCache = null;
    currentBookTab = "all_books";
    listPageIndex = 0;
    editingWordId = null;
    if (typeof resetDrawDeck === "function") {
        resetDrawDeck();
    }
    updateSyncWarningBanner(false);
    var searchInput = document.getElementById("search-input");
    if (searchInput) searchInput.value = "";
    var quickInput = document.getElementById("quick-add-input");
    if (quickInput) quickInput.value = "";
    try {
        localStorage.removeItem(LOCAL_STORAGE_V2_KEY);
        localStorage.removeItem("kuji_updated_at");
        localStorage.removeItem("kuji_pending_sync");
        localStorage.removeItem("kuji_last_synced_cloud_at");
        localStorage.removeItem("kuji_last_uid");
        clearLegacyLocalKeys();
        sessionStorage.removeItem("kuji_book_tab");
    } catch (e) {}
}

function handleUserLoggedIn(user) {
    if (!user || !user.uid) return;

    var isSameActiveUser = Boolean(currentUser && currentUser.uid === user.uid && activeDbRef);
    var ownerUid = getLocalDataOwnerUid();

    // ローカルデータの所有者が現在のログインユーザーと一致しない場合は完全消去（別アカウントへの混入防止）
    if (ownerUid !== user.uid) {
        clearLocalUserData();
    } else if (bookList.length === 0 && wordList.length === 0) {
        loadLocalData();
    }

    currentUser = user;
    isPopupAuthInProgress = false;
    clearAuthPending();

    try {
        localStorage.setItem("kuji_logged_in_hint", "1");
        localStorage.setItem("kuji_last_uid", user.uid);
    } catch (e) {}
    if (document.documentElement) {
        document.documentElement.classList.add("auth-hint-logged-in");
    }
    if (!isSameActiveUser && bookList.length === 0 && wordList.length === 0) {
        isInitialCloudLoading = true;
    }
    updateAuthUI(user);
    setGateVisibility(true, "", false);
    refreshUI();

    if (!isSameActiveUser) {
        startCloudSync(user);
    }
}

function handleUserLoggedOut(explicitLogout) {
    currentUser = null;
    isPopupAuthInProgress = false;
    isInitialCloudLoading = false;
    clearAuthPending();
    updateSyncWarningBanner(false);

    if (activeDbRef) {
        activeDbRef.off();
        activeDbRef = null;
    }
    cloudStateCache = null;

    // ローカル確認モード中（かつ明示的ログアウトではない初期未ログイン判定時）はローカル確認データを保持
    if (!explicitLogout && isLocalEnvironment() && sessionStorage.getItem("kuji_local_preview") === "1") {
        try {
            localStorage.removeItem("kuji_logged_in_hint");
        } catch (e) {}
        updateAuthUI(null);
        setGateVisibility(true, "", false);
        updateSyncStatus("ローカル確認中", false);
        refreshUI();
        return;
    }

    if (explicitLogout) {
        clearLocalUserData();
    } else {
        bookList = [];
        wordList = [];
        bookCoverCache = Object.create(null);
    }

    try {
        localStorage.removeItem("kuji_logged_in_hint");
        if (explicitLogout) {
            sessionStorage.removeItem("kuji_local_preview");
        }
    } catch (e) {}
    if (document.documentElement) {
        document.documentElement.classList.remove("auth-hint-logged-in");
    }
    updateAuthUI(null);
    refreshUI();

    setGateVisibility(
        false,
        "単語・グループデータはGoogleアカウントでクラウド同期・保護されています。ログインして利用を開始してください。",
        true
    );
}

function initFirebase() {
    if (typeof firebase === "undefined") {
        setGateVisibility(false, "ネットワーク接続を確認してください。", false);
        return;
    }
    try {
        if (!firebase.apps.length) {
            firebase.initializeApp(firebaseConfig);
        }
        fbAuth = firebase.auth();
        fbDb = firebase.database();

        if (isAuthPendingState()) {
            setGateVisibility(false, "Google認証を確認しています...", false);
        }

        var redirectSettled = false;
        var pendingTimeoutTimer = null;

        // 認証保留中の場合のセーフティタイマー（万一認証中断・タイムアウト時のみゲートを戻す）
        if (isAuthPendingState()) {
            pendingTimeoutTimer = setTimeout(function() {
                if (!currentUser && !(fbAuth && fbAuth.currentUser) && !isPopupAuthInProgress) {
                    handleUserLoggedOut(false);
                }
            }, 15000);
        }

        // リダイレクト認証結果の監視
        fbAuth.getRedirectResult().then(function(result) {
            redirectSettled = true;
            if (result && result.user) {
                if (pendingTimeoutTimer) clearTimeout(pendingTimeoutTimer);
                handleUserLoggedIn(result.user);
            } else if (isAuthPendingState()) {
                // getRedirectResult が空で解決した場合も onAuthStateChanged の復元完了を少し待ってから判定
                setTimeout(function() {
                    if (!currentUser && !(fbAuth && fbAuth.currentUser) && !isPopupAuthInProgress) {
                        if (pendingTimeoutTimer) clearTimeout(pendingTimeoutTimer);
                        handleUserLoggedOut(false);
                    }
                }, 1200);
            }
        }).catch(function(err) {
            redirectSettled = true;
            if (pendingTimeoutTimer) clearTimeout(pendingTimeoutTimer);
            console.error("Redirect auth error:", err);
            handleUserLoggedOut(false);
        });

        // 認証状態の監視
        fbAuth.onAuthStateChanged(function(user) {
            if (user) {
                if (pendingTimeoutTimer) clearTimeout(pendingTimeoutTimer);
                handleUserLoggedIn(user);
            } else {
                // ポップアップ認証中、またはリダイレクト認証保留中は未ログインゲート画面への差し戻しを抑止
                if (isPopupAuthInProgress || isAuthPendingState()) {
                    return;
                }
                handleUserLoggedOut(false);
            }
        });
    } catch (e) {
        console.error("Firebase init error:", e);
        isInitialCloudLoading = false;
        setGateVisibility(false, "認証システムの初期化に失敗しました。", true);
    }
}

function syncHeaderStatusUI(text, isSynced, detailTitle) {
    var statusElem = document.getElementById("sync-status");
    var statusBtn = document.getElementById("sync-status-btn");
    var menuInfo = document.getElementById("settings-menu-sync-info");

    if (statusElem) {
        statusElem.textContent = text;
        statusElem.className = isSynced ? "sync-status synced" : "sync-status";
        if (typeof detailTitle === "string") {
            statusElem.title = detailTitle;
        }
    }
    var tooltipText = (statusElem && statusElem.title)
        ? (text + "（" + statusElem.title + "）")
        : text;
    if (statusBtn) {
        statusBtn.classList.toggle("is-synced", Boolean(isSynced));
        statusBtn.title = tooltipText;
        statusBtn.setAttribute("aria-label", "同期状態: " + tooltipText);
    }
    if (menuInfo) {
        menuInfo.textContent = tooltipText;
    }
}

function updateAuthUI(user) {
    var btnElem = document.getElementById("auth-btn");
    if (!btnElem) return;

    if (user) {
        var detail = user.email ? ("ログイン中: " + user.email) : "";
        syncHeaderStatusUI("同期中", true, detail);
        btnElem.textContent = "ログアウト";
    } else {
        syncHeaderStatusUI("未ログイン", false, "");
        btnElem.textContent = "ログイン";
    }
}

function updateSyncStatus(text, isSynced) {
    syncHeaderStatusUI(text, isSynced);
}

function handleAuthClick() {
    if (!fbAuth) {
        alert("Firebaseの読み込み中です。少し待ってから再度お試しください。");
        return;
    }
    var activeUser = currentUser || (fbAuth ? fbAuth.currentUser : null);
    if (activeUser) {
        var hasUnsynced = false;
        try {
            hasUnsynced = (localStorage.getItem("kuji_pending_sync") === "1") && (getLocalDataOwnerUid() === activeUser.uid);
        } catch (e) {}
        var confirmMsg = hasUnsynced
            ? "まだクラウドに同期されていない単語・グループがあります。\nこのままログアウトすると未同期のデータは消去されます。\n（ネット接続を確認して「同期済み」になるのを待つことをおすすめします）\n\n本当にログアウトしますか？"
            : "ログアウトしますか？";
        if (confirm(confirmMsg)) {
            clearAuthPending();
            clearLocalUserData();
            fbAuth.signOut().then(function() {
                handleUserLoggedOut(true);
            }).catch(function(err) {
                console.error("Sign out error:", err);
                handleUserLoggedOut(true);
            });
        }
    } else {
        isPopupAuthInProgress = true;
        setAuthPendingState();
        setGateVisibility(false, "Googleアカウントでログイン中...", false);

        var provider = new firebase.auth.GoogleAuthProvider();
        provider.setCustomParameters({ prompt: "select_account" });

        fbAuth.signInWithPopup(provider).then(function(result) {
            isPopupAuthInProgress = false;
            if (result && result.user) {
                handleUserLoggedIn(result.user);
            }
        }).catch(function(err) {
            isPopupAuthInProgress = false;
            if (err && (err.code === "auth/popup-blocked" || err.code === "auth/operation-not-supported-in-this-environment")) {
                setAuthPendingState();
                try {
                    sessionStorage.setItem("kuji_redirect_login", "1");
                    if (document.documentElement) {
                        document.documentElement.classList.add("auth-hint-redirecting");
                    }
                } catch (e) {}
                fbAuth.signInWithRedirect(provider);
            } else if (err && err.code !== "auth/popup-closed-by-user") {
                clearAuthPending();
                alert("ログインエラー: " + err.message);
                handleUserLoggedOut(false);
            } else {
                // ポップアップがキャンセルされた場合
                clearAuthPending();
                handleUserLoggedOut(false);
            }
        });
    }
}

function startCloudSync(user) {
    if (!fbDb || !user || !user.uid) {
        isInitialCloudLoading = false;
        return;
    }
    registerSyncLifecycleListeners();
    if (activeDbRef) activeDbRef.off();

    var ownerUid = getLocalDataOwnerUid();
    if (ownerUid !== user.uid) {
        clearLocalUserData();
    }
    try {
        localStorage.setItem("kuji_last_uid", user.uid);
    } catch (e) {}

    activeDbRef = fbDb.ref("users/" + user.uid);
    activeDbRef.on("value", function(snapshot) {
        var wasInitialLoading = isInitialCloudLoading;
        isInitialCloudLoading = false;
        var isOwnedByCurrentUser = (getLocalDataOwnerUid() === user.uid);
        var hasPendingLocal = isOwnedByCurrentUser && (localStorage.getItem("kuji_pending_sync") === "1");
        var localUpdatedAt = isOwnedByCurrentUser ? Number(localStorage.getItem("kuji_updated_at") || 0) : 0;
        var hasLocalData = isOwnedByCurrentUser && (bookList.length > 0 || wordList.length > 0);

        if (snapshot.exists()) {
            var data = snapshot.val();
            var cloudParsed = parseCloudSnapshotToV2(data);
            var cloudUpdatedAt = (data && typeof data.clientUpdatedAt === "number") ? data.clientUpdatedAt : 0;
            cloudStateCache = {
                isV2: cloudParsed.isV2,
                booksJson: cloudParsed.booksJson,
                wordsJson: cloudParsed.wordsJson,
                lastClientUpdatedAt: cloudUpdatedAt
            };

            var hasCloudData = (cloudParsed.books.length > 0 || cloudParsed.words.length > 0);
            var lastSyncedCloudAt = Number(localStorage.getItem("kuji_last_synced_cloud_at") || 0);

            // ① 未同期のローカル変更と他端末によるクラウド更新が衝突した場合は、上書きせず両方を統合（マージ）
            var isCloudChangedSinceLastSync = hasCloudData && (cloudUpdatedAt > lastSyncedCloudAt);
            var isConflictWithPendingLocal = hasPendingLocal && hasLocalData && isCloudChangedSinceLastSync &&
                !isDataEqual(bookList, wordList, cloudParsed.books, cloudParsed.words);

            if (isConflictWithPendingLocal) {
                var merged = mergeBackupIntoCurrentData(bookList, wordList, cloudParsed.books, cloudParsed.words);
                bookList = merged.books;
                wordList = merged.words;
                deduplicateDataInPlace();
                var mergedTs = Math.max(Date.now(), localUpdatedAt, cloudUpdatedAt);
                storeLocalData(mergedTs, true);
                refreshUI();
                pushLocalToCloud(mergedTs);
                return;
            }

            // ② 同一ユーザーのローカルがクラウドより明確に新しい場合のみクラウドへ送信
            var isLocalNewerThanCloud = (localUpdatedAt > cloudUpdatedAt) || (cloudUpdatedAt === 0 && hasPendingLocal);
            if (isLocalNewerThanCloud && hasLocalData) {
                pushLocalToCloud(localUpdatedAt || Date.now());
                return;
            }

            // ③ クラウド側データをローカルへ反映
            if (cloudUpdatedAt >= localUpdatedAt || !hasLocalData) {
                var same = isDataEqual(bookList, wordList, cloudParsed.books, cloudParsed.words);
                bookList = cloudParsed.books;
                wordList = cloudParsed.words;
                deduplicateDataInPlace();
                var didMigrateNewest = migrateBookListToNewestFirstOnce();
                var nextTs = didMigrateNewest ? Math.max(Date.now(), cloudUpdatedAt) : (cloudUpdatedAt || Date.now());
                storeLocalData(nextTs, didMigrateNewest);
                if (!didMigrateNewest) {
                    localStorage.removeItem("kuji_pending_sync");
                    if (cloudUpdatedAt > 0) {
                        try { localStorage.setItem("kuji_last_synced_cloud_at", String(cloudUpdatedAt)); } catch (e) {}
                    }
                }

                if (!same || wasInitialLoading || didMigrateNewest) {
                    refreshUI();
                }

                // クラウドが旧形式(v1)だった場合は自動的にv2 JSON形式へアップグレード保存、または新しい順移行を同期
                if ((!cloudParsed.isV2 && hasCloudData) || didMigrateNewest) {
                    pushLocalToCloud(nextTs);
                    return;
                }
            } else if (wasInitialLoading) {
                refreshUI();
            }
            updateSyncStatus("同期済み", true);
            updateSyncWarningBanner(false);
        } else {
            cloudStateCache = { isV2: true, booksJson: {}, wordsJson: {}, lastClientUpdatedAt: 0 };
            if (hasLocalData && hasPendingLocal) {
                pushLocalToCloud(Date.now());
            } else {
                bookList = [];
                wordList = [];
                storeLocalData(Date.now(), false);
                refreshUI();
                updateSyncStatus("同期済み", true);
            }
        }
    }, function(err) {
        console.error("Snapshot error:", err);
        var wasInitialLoading = isInitialCloudLoading;
        isInitialCloudLoading = false;
        if (wasInitialLoading) refreshUI();
        updateSyncStatus("設定確認", false);
        try {
            if (localStorage.getItem("kuji_pending_sync") === "1") {
                updateSyncWarningBanner(true, "クラウドとの通信に失敗しました（この端末には保存済み）");
            }
        } catch (e) {}
    });
}

// ==================== バックアップ保存（JSONエクスポート） / 復元（インポート） ====================

function exportBackupJson() {
    var now = new Date();
    var pad = function(n) { return String(n).padStart(2, "0"); };
    var stamp = now.getFullYear() +
        pad(now.getMonth() + 1) +
        pad(now.getDate()) + "-" +
        pad(now.getHours()) +
        pad(now.getMinutes()) +
        pad(now.getSeconds());

    var payload = {
        app: "jinsei-tango",
        version: DATA_SCHEMA_VERSION,
        exportedAt: now.toISOString(),
        books: bookList.map(function(b, idx) {
            return toCloudBookRecord(b, idx);
        }),
        words: wordList.map(function(w) {
            return {
                id: String(w.id || "").slice(0, MAX_ENTITY_ID_LENGTH),
                word: String(w.word || "").slice(0, MAX_WORD_LENGTH),
                meaning: String(w.meaning || "").slice(0, MAX_MEANING_LENGTH),
                bookId: String(w.bookId || "uncategorized").slice(0, MAX_ENTITY_ID_LENGTH),
                isAutoMeaning: Boolean(w.isAutoMeaning),
                noMeaningNeeded: Boolean(w.noMeaningNeeded),
                order: typeof w.order === "number" ? w.order : 0,
                createdAt: w.createdAt || 0
            };
        })
    };

    try {
        var jsonText = JSON.stringify(payload, null, 2);
        var blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "jinsei-tango-backup-" + stamp + ".json";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(function() { URL.revokeObjectURL(url); }, 1000);

        if (typeof showSaveFeedback === "function") {
            showSaveFeedback("バックアップを保存しました（グループ " + bookList.length + "件・単語 " + wordList.length + "件）");
        }
    } catch (e) {
        console.error("Backup export error:", e);
        alert("バックアップの保存に失敗しました。");
    }
}

function parseBackupJsonToV2(parsed) {
    if (!parsed || typeof parsed !== "object") return null;

    var target = parsed;
    // Firebase コンソールからエクスポートした { users: { <uid>: { ... } } } 形式にも対応
    if (!target.books && !target.words && target.users && typeof target.users === "object") {
        var uids = Object.keys(target.users);
        if (uids.length > 0 && target.users[uids[0]] && typeof target.users[uids[0]] === "object") {
            target = target.users[uids[0]];
        }
    }

    var rawBooksList = [];
    if (Array.isArray(target.books)) {
        rawBooksList = target.books;
    } else if (target.books && typeof target.books === "object") {
        rawBooksList = Object.keys(target.books).map(function(k) {
            var item = target.books[k];
            return (item && typeof item === "object") ? Object.assign({ id: k }, item) : null;
        }).filter(Boolean);
    }

    var rawWordsList = [];
    if (Array.isArray(target.words)) {
        rawWordsList = target.words;
    } else if (target.words && typeof target.words === "object") {
        rawWordsList = Object.keys(target.words).map(function(k) {
            var item = target.words[k];
            return (item && typeof item === "object") ? Object.assign({ id: k }, item) : null;
        }).filter(Boolean);
    }

    if (!Array.isArray(target.books) && !(target.books && typeof target.books === "object") &&
        !Array.isArray(target.words) && !(target.words && typeof target.words === "object")) {
        return null;
    }

    var normBooks = rawBooksList.map(normalizeBookRecord).filter(Boolean);
    normBooks.sort(function(a, b) { return (a.order || 0) - (b.order || 0); });

    var normWords = rawWordsList.map(normalizeWordRecord).filter(Boolean);
    normWords.sort(function(a, b) { return (a.order || 0) - (b.order || 0); });

    return { books: normBooks, words: normWords };
}

// 現在のデータを保持したまま、バックアップ側の不足データ・未設定項目を安全に統合（マージ）
function mergeBackupIntoCurrentData(currentBooks, currentWords, backupBooks, backupWords) {
    var mergedBooks = (Array.isArray(currentBooks) ? currentBooks : []).map(function(b) {
        return Object.assign({}, b);
    });
    var mergedWords = (Array.isArray(currentWords) ? currentWords : []).map(function(w) {
        return Object.assign({}, w);
    });

    var bookById = Object.create(null);
    var isbnToBookId = Object.create(null);
    mergedBooks.forEach(function(b) {
        if (!b || !b.id) return;
        bookById[b.id] = b;
        if (b.isbn) isbnToBookId[b.isbn] = b.id;
    });

    var bookIdRemap = Object.create(null);
    var addedBooks = 0;

    (Array.isArray(backupBooks) ? backupBooks : []).forEach(function(bb) {
        if (!bb || !bb.id) return;
        var existing = bookById[bb.id] || (bb.isbn && isbnToBookId[bb.isbn] ? bookById[isbnToBookId[bb.isbn]] : null);
        if (existing) {
            bookIdRemap[bb.id] = existing.id;
            if (!existing.cover && bb.cover) existing.cover = bb.cover;
            if (!existing.author && bb.author) existing.author = bb.author;
            if (!existing.isbn && bb.isbn) {
                existing.isbn = bb.isbn;
                isbnToBookId[bb.isbn] = existing.id;
            }
        } else {
            var clonedBook = Object.assign({}, bb, { order: mergedBooks.length * 10 });
            mergedBooks.push(clonedBook);
            bookById[clonedBook.id] = clonedBook;
            if (clonedBook.isbn) isbnToBookId[clonedBook.isbn] = clonedBook.id;
            bookIdRemap[bb.id] = clonedBook.id;
            addedBooks++;
        }
    });

    var wordByNorm = Object.create(null);
    var usedWordIds = Object.create(null);
    var maxOrder = 0;

    mergedWords.forEach(function(w) {
        if (!w || !w.word) return;
        var norm = normalizeWordKey(w.word);
        if (norm && !wordByNorm[norm]) {
            wordByNorm[norm] = w;
        }
        if (w.id) usedWordIds[w.id] = true;
        if (typeof w.order === "number" && w.order > maxOrder) {
            maxOrder = w.order;
        }
    });

    var addedWords = 0;
    var updatedWords = 0;

    (Array.isArray(backupWords) ? backupWords : []).forEach(function(bw) {
        if (!bw || !bw.word) return;
        var norm = normalizeWordKey(bw.word);
        if (!norm) return;

        var rawBookId = bw.bookId || "uncategorized";
        var mappedBookId = (rawBookId !== "uncategorized" && bookIdRemap[rawBookId])
            ? bookIdRemap[rawBookId]
            : (rawBookId !== "uncategorized" && bookById[rawBookId] ? rawBookId : "uncategorized");

        var existingWord = wordByNorm[norm];
        if (!existingWord) {
            var nextId = (bw.id && !usedWordIds[bw.id]) ? bw.id : generateNewWordId();
            usedWordIds[nextId] = true;
            maxOrder += 10;
            var clonedWord = Object.assign({}, bw, {
                id: nextId,
                bookId: mappedBookId,
                order: maxOrder
            });
            mergedWords.push(clonedWord);
            wordByNorm[norm] = clonedWord;
            addedWords++;
        } else {
            var didUpdate = false;
            var curHasInfo = Boolean((existingWord.meaning && existingWord.meaning.trim() !== "") || existingWord.noMeaningNeeded);
            var bakHasMeaning = Boolean(bw.meaning && bw.meaning.trim() !== "");
            if (!curHasInfo && (bakHasMeaning || bw.noMeaningNeeded)) {
                existingWord.meaning = bakHasMeaning ? bw.meaning : "";
                existingWord.isAutoMeaning = bakHasMeaning ? Boolean(bw.isAutoMeaning) : false;
                existingWord.noMeaningNeeded = bakHasMeaning ? false : Boolean(bw.noMeaningNeeded);
                didUpdate = true;
            }
            if ((!existingWord.bookId || existingWord.bookId === "uncategorized") && mappedBookId !== "uncategorized") {
                existingWord.bookId = mappedBookId;
                didUpdate = true;
            }
            if (didUpdate) updatedWords++;
        }
    });

    return {
        books: mergedBooks,
        words: mergedWords,
        addedBooks: addedBooks,
        addedWords: addedWords,
        updatedWords: updatedWords
    };
}

function importBackupJsonFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(e) {
        try {
            var text = String((e && e.target && e.target.result) || "");
            var parsed = JSON.parse(text);
            var restored = parseBackupJsonToV2(parsed);
            if (!restored) {
                alert("バックアップファイルの形式が正しくありません。");
                return;
            }

            var preview = mergeBackupIntoCurrentData(bookList, wordList, restored.books, restored.words);
            if (preview.addedBooks === 0 && preview.addedWords === 0 && preview.updatedWords === 0) {
                alert("バックアップ内のデータはすべてすでに登録済みのため、変更はありませんでした。");
                return;
            }

            var detailParts = [];
            if (preview.addedBooks > 0) detailParts.push("グループ追加 " + preview.addedBooks + " 件");
            if (preview.addedWords > 0) detailParts.push("単語追加 " + preview.addedWords + " 件");
            if (preview.updatedWords > 0) detailParts.push("未設定項目の補完 " + preview.updatedWords + " 件");

            var ok = confirm(
                "バックアップデータを現在のデータに統合しますか？\n" +
                "反映内容：" + detailParts.join("・") + "\n" +
                "※現在の単語・グループは削除されません。"
            );
            if (!ok) return;

            bookList = preview.books;
            wordList = preview.words;
            editingWordId = null;

            deduplicateDataInPlace();
            if (typeof resetDrawDeck === "function") {
                resetDrawDeck();
            }
            saveAllData(false);
            refreshUI();

            if (typeof showSaveFeedback === "function") {
                showSaveFeedback("バックアップを統合しました（" + detailParts.join("・") + "）");
            }
        } catch (err) {
            console.error("Backup import error:", err);
            alert("JSONファイルの読み込みに失敗しました。ファイルが破損していないか確認してください。");
        }
    };
    reader.onerror = function() {
        alert("ファイルの読み込みに失敗しました。");
    };
    reader.readAsText(file, "utf-8");
}
