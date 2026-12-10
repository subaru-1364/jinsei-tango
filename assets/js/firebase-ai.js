// ==================== Firebase AI Logic (Gemini Developer API / Sparkプラン無料枠) ====================
// ユーザーによるAPIキー入力不要。Firebaseコンソールで「AI Logic → Gemini Developer API」を有効化して利用します。

import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-app.js";
import { getAI, getGenerativeModel, GoogleAIBackend } from "https://www.gstatic.com/firebasejs/13.4.0/firebase-ai.js";

const AI_APP_NAME = "kuji-ai-logic";
let cachedModel = null;

function getFirebaseAiModel() {
    if (cachedModel) return cachedModel;
    const cfg = (typeof window !== "undefined" && window.firebaseConfig) ? window.firebaseConfig : null;
    if (!cfg || !cfg.apiKey || !cfg.projectId) {
        return null;
    }
    const existing = getApps().find((a) => a.name === AI_APP_NAME);
    const aiApp = existing ? getApp(AI_APP_NAME) : initializeApp(cfg, AI_APP_NAME);
    const ai = getAI(aiApp, { backend: new GoogleAIBackend() });
    cachedModel = getGenerativeModel(ai, {
        model: "gemini-2.5-flash",
        generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 300,
            responseMimeType: "application/json"
        }
    });
    return cachedModel;
}

window.generateWordMeaningWithFirebaseAI = async function(promptText) {
    if (!promptText) return "";
    try {
        const model = getFirebaseAiModel();
        if (!model) return "";
        const result = await model.generateContent(promptText);
        if (!result || !result.response) return "";
        return typeof result.response.text === "function" ? (result.response.text() || "") : "";
    } catch (err) {
        console.warn("Firebase AI Logic fallback skipped:", err && err.message ? err.message : err);
        return "";
    }
};
