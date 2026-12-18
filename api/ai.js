export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    const apiKey = String(process.env.GEMINI_API_KEY || '').trim();
    const model = String(process.env.GEMINI_MODEL || 'gemini-3.1-flash-lite').trim();
    const dailyQuota = Number(process.env.AI_DAILY_QUOTA || 15);

    if (!apiKey) {
        return res.status(200).json({
            ok: false,
            configured: false,
            quota: dailyQuota,
            reply: 'AI abhi configured nahi hai — Vercel me GEMINI_API_KEY environment variable add karein.'
        });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) { body = {}; }
    }

    const prompt = String(body?.prompt || '').trim();
    const usedToday = Number(body?.usedToday || 0);

    if (!prompt) {
        return res.status(400).json({ ok: false, error: 'Prompt is empty' });
    }

    if (usedToday >= dailyQuota) {
        return res.status(429).json({
            ok: false,
            configured: true,
            quotaExceeded: true,
            quota: dailyQuota,
            reply: `Aaj ka AI quota (${dailyQuota}/${dailyQuota}) khatam ho gaya hai. Kal dobara try karein.`
        });
    }

    try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: { temperature: 0.7, maxOutputTokens: 512 }
            })
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            return res.status(response.status).json({
                ok: false,
                configured: true,
                quota: dailyQuota,
                reply: data?.error?.message || 'AI response error. Please try again.'
            });
        }

        const replyText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'No response received.';
        return res.status(200).json({
            ok: true,
            configured: true,
            quota: dailyQuota,
            model,
            reply: replyText
        });
    } catch (err) {
        return res.status(500).json({
            ok: false,
            configured: true,
            quota: dailyQuota,
            reply: 'Network error while contacting Gemini API.'
        });
    }
}
