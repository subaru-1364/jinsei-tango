// ==================== アプリケーション初期化・全体制御 (app.js) ====================

function setGateVisibility(isLoggedIn, messageText, showButton) {
    var gate = document.getElementById("login-gate");
    var main = document.getElementById("app-main");
    var gateMsg = document.getElementById("gate-message");
    var gateBtn = document.getElementById("gate-login-btn");
    var localBtn = document.getElementById("gate-local-btn");

    if (document.documentElement) {
        if (isLoggedIn) {
            document.documentElement.classList.add("auth-hint-logged-in");
            document.documentElement.classList.remove("auth-hint-pending");
            document.documentElement.classList.remove("auth-hint-redirecting");
        } else {
            document.documentElement.classList.remove("auth-hint-logged-in");
        }
    }

    if (gate && main) {
        gate.style.display = isLoggedIn ? "none" : "flex";
        main.style.display = isLoggedIn ? "flex" : "none";
    }
    if (gateMsg && messageText) {
        gateMsg.textContent = messageText;
    }
    if (gateBtn) {
        gateBtn.style.display = showButton ? "inline-flex" : "none";
    }
    if (localBtn) {
        localBtn.style.display = (!isLoggedIn && isLocalEnvironment()) ? "inline-flex" : "none";
    }
}

function closeSettingsMenu() {
    var menu = document.getElementById("header-settings-menu");
    var btn = document.getElementById("settings-menu-btn");
    if (menu) menu.style.display = "none";
    if (btn) btn.setAttribute("aria-expanded", "false");
}

function toggleSettingsMenu(event) {
    if (event) event.stopPropagation();
    closeSyncTooltip();
    var menu = document.getElementById("header-settings-menu");
    var btn = document.getElementById("settings-menu-btn");
    if (!menu || !btn) return;
    var willOpen = (menu.style.display === "none" || menu.style.display === "");
    menu.style.display = willOpen ? "flex" : "none";
    btn.setAttribute("aria-expanded", willOpen ? "true" : "false");
}

function handleAuthFromMenu() {
    closeSettingsMenu();
    handleAuthClick();
}

function handleBackupExportFromMenu() {
    closeSettingsMenu();
    if (typeof exportBackupJson === "function") {
        exportBackupJson();
    }
}

function handleBackupImportFromMenu() {
    closeSettingsMenu();
    var fileInput = document.getElementById("backup-file-input");
    if (fileInput) {
        fileInput.value = "";
        fileInput.click();
    }
}

function handleBackupFileChange(inputEl) {
    if (!inputEl || !inputEl.files || !inputEl.files[0]) return;
    var file = inputEl.files[0];
    inputEl.value = "";
    if (typeof importBackupJsonFile === "function") {
        importBackupJsonFile(file);
    }
}

function closeSyncTooltip() {
    var wrap = document.querySelector(".sync-status-wrap");
    if (wrap) wrap.classList.remove("is-tooltip-open");
}

function toggleSyncTooltip(event) {
    if (event) event.stopPropagation();
    closeSettingsMenu();
    var wrap = document.querySelector(".sync-status-wrap");
    if (!wrap) return;
    wrap.classList.toggle("is-tooltip-open");
}

function enterLocalPreviewMode() {
    sessionStorage.setItem("kuji_local_preview", "1");
    setGateVisibility(true, "", false);
    updateSyncStatus("ローカル確認中", false);
    refreshUI();
}

function refreshUI() {
    syncConfirmToggleUI();
    syncWordSortUI();
    renderBookTabs();
    renderActiveBookMeta();

    var wordListContainer = document.getElementById("word-list");
    if (wordListContainer) {
        var searchInput = document.getElementById("search-input");
        renderWordCards(searchInput ? searchInput.value : "");
        updateDrawDeckInfo();
    }
}

// ページ読み込み時の初期化
window.addEventListener("DOMContentLoaded", function() {
    syncConfirmToggleUI();

    var hasAuthHint = false;
    var lastUid = "";
    try {
        hasAuthHint = (localStorage.getItem("kuji_logged_in_hint") === "1");
        lastUid = localStorage.getItem("kuji_last_uid") || "";
    } catch (e) {}

    if (isLocalEnvironment() && !hasAuthHint) {
        loadLocalData();
        enterLocalPreviewMode();
    } else if (hasAuthHint) {
        if (lastUid && getLocalDataOwnerUid() === lastUid) {
            loadLocalData();
        }
        if (bookList.length === 0 && wordList.length === 0) {
            isInitialCloudLoading = true;
        }
        refreshUI();
    }
    initFirebase();

    var coverModal = document.getElementById("book-cover-modal");
    if (coverModal) {
        coverModal.addEventListener("click", function(e) {
            if (e.target === coverModal) {
                closeBookCoverModal();
            }
        });
    }

    var wordAddModal = document.getElementById("word-add-modal");
    if (wordAddModal) {
        wordAddModal.addEventListener("click", function(e) {
            if (e.target === wordAddModal) {
                closeWordAddModal();
            }
        });
    }

    var quickAddInput = document.getElementById("quick-add-input");
    if (quickAddInput) {
        quickAddInput.addEventListener("keydown", function(e) {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                addQuickWordFromModal();
            }
        });
    }

    document.addEventListener("click", function(e) {
        var menuWrap = document.querySelector(".settings-menu-wrap");
        if (menuWrap && !menuWrap.contains(e.target)) {
            closeSettingsMenu();
        }
        var syncWrap = document.querySelector(".sync-status-wrap");
        if (syncWrap && !syncWrap.contains(e.target)) {
            closeSyncTooltip();
        }
    });

    window.addEventListener("keydown", function(e) {
        if (e.key === "Escape") {
            closeSettingsMenu();
            closeSyncTooltip();
            var bsm = document.getElementById("book-search-modal");
            if (bsm && bsm.style.display !== "none") {
                closeBookSearchModal();
                return;
            }
            var wam = document.getElementById("word-add-modal");
            if (wam && wam.style.display !== "none") {
                closeWordAddModal();
                return;
            }
            var cm = document.getElementById("book-cover-modal");
            if (cm && cm.style.display !== "none") {
                closeBookCoverModal();
            }
        }
    });
});

// モーダル内に未追加の入力がある状態で誤ってタブを閉じようとした場合のみ警告
window.addEventListener("beforeunload", function(event) {
    var quickInput = document.getElementById("quick-add-input");
    if (!ignoreBeforeUnload && quickInput && quickInput.value.trim() !== "") {
        event.preventDefault();
        event.returnValue = "";
    }
});
