// ==================== Firebase AI Logic (Gemini Developer API / Sparkプラン無料枠) ====================
// ユーザーによるAPIキー入力不要。Firebaseコンソールで「AI Logic → Gemini Developer API」を有効化して利用します。

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAI, getGenerativeModel, GoogleAIBackend } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-ai.js";

const AI_APP_NAME = "kuji-ai-logic";
let cachedAi = null;
let cachedPrimaryModel = null;
let cachedFallbackModel = null;

function getFirebaseAiInstance() {
    if (cachedAi) return cachedAi;
    const cfg = (typeof window !== "undefined" && window.firebaseConfig) ? window.firebaseConfig : null;
    if (!cfg || !cfg.apiKey || !cfg.projectId) {
        return null;
    }
    const existing = getApps().find((a) => a.name === AI_APP_NAME);
    const aiApp = existing ? getApp(AI_APP_NAME) : initializeApp(cfg, AI_APP_NAME);
    cachedAi = getAI(aiApp, { backend: new GoogleAIBackend() });
    return cachedAi;
}

function getPrimaryModel() {
    if (cachedPrimaryModel) return cachedPrimaryModel;
    const ai = getFirebaseAiInstance();
    if (!ai) return null;
    cachedPrimaryModel = getGenerativeModel(ai, {
        model: "gemini-2.5-flash",
        generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 512,
            responseMimeType: "application/json",
            thinkingConfig: { thinkingBudget: 0 }
        }
    });
    return cachedPrimaryModel;
}

function getFallbackModel() {
    if (cachedFallbackModel) return cachedFallbackModel;
    const ai = getFirebaseAiInstance();
    if (!ai) return null;
    cachedFallbackModel = getGenerativeModel(ai, {
        model: "gemini-2.5-flash",
        generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 1024
        }
    });
    return cachedFallbackModel;
}

window.generateWordMeaningWithFirebaseAI = async function(promptText) {
    if (!promptText) return "";
    try {
        const model = getPrimaryModel();
        if (!model) {
            console.warn("Firebase AI Logic: firebaseConfig が未初期化です");
            return "";
        }
        const result = await model.generateContent(promptText);
        const text = (result && result.response && typeof result.response.text === "function")
            ? (result.response.text() || "")
            : "";
        if (text.trim()) {
            return text;
        }
    } catch (err) {
        console.warn("Firebase AI Logic primary call failed:", err && err.message ? err.message : err);
    }

    // フォールバック設定（thinkingConfig / JSONモード非対応時や空返却時の再試行）
    try {
        const fbModel = getFallbackModel();
        if (!fbModel) return "";
        const fbResult = await fbModel.generateContent(promptText);
        return (fbResult && fbResult.response && typeof fbResult.response.text === "function")
            ? (fbResult.response.text() || "")
            : "";
    } catch (fbErr) {
        console.warn("Firebase AI Logic fallback failed:", fbErr && fbErr.message ? fbErr.message : fbErr);
        return "";
    }
};
