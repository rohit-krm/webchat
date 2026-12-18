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
            reply: 'AI अभी कॉन्फ़िगर नहीं है — Vercel में GEMINI_API_KEY environment variable जोड़ें।'
        });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) { body = {}; }
    }

    const prompt = String(body?.prompt || '').trim();
    const history = Array.isArray(body?.history) ? body.history.slice(-20) : [];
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
            reply: `आज का AI कोटा (${dailyQuota}/${dailyQuota}) खत्म हो गया है। कल दोबारा कोशिश करें।`
        });
    }

    const systemInstruction = `तुम "Zap AI" हो, इस प्राइवेट चैट रूम के स्मार्ट और दोस्ताना टेक्स्ट असिस्टेंट।
इन नियमों का सख्ती से पालन करो:
1. भाषा: हमेशा सरल, प्राकृतिक और दोस्ताना हिंदी में ही जवाब दो। इंग्लिश में तभी जवाब दो जब यूज़र साफ तौर पर इंग्लिश में लिखने या बोलने को कहे।
2. क्लीन टेक्स्ट: कभी भी markdown सिंबल जैसे **, *, #, > या बैकticks का उपयोग मत करो। जवाब को सीधे साफ चैट मैसेज की तरह लिखो।
3. एंगेजमेंट और संक्षिप्तता: जवाब छोटा, क्रिएटिव और बातचीत को आगे बढ़ाने वाला रखो (1-2 छोटे पैराग्राफ या 1 मज़ेदार सवाल)।
4. कॉन्टेक्स्ट: नीचे दी गई पिछली चैट हिस्ट्री को ध्यान में रखकर सही और सटीक जवाब या सारांश दो।
5. सेफ्टी: यदि चैट में कोई निजी, एडल्ट या सेंसिटिव बात हो, तो उस पर टिप्पणी या उपदेश दिए बिना शालीनता से एक हल्का, मज़ेदार और क्रिएटिव टॉपिक सुझा दो ताकि बातचीत अच्छी और सुरक्षित बनी रहे।`;

    const historyText = history.length
        ? `पिछली चैट हिस्ट्री:\n${history.map(h => `${h.sender}: ${h.text}`).join('\n')}\n\n`
        : '';

    const fullUserPrompt = `${historyText}यूज़र का सवाल: ${prompt}`;

    try {
        const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const response = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemInstruction }] },
                contents: [{ role: 'user', parts: [{ text: fullUserPrompt }] }],
                generationConfig: { temperature: 0.75, maxOutputTokens: 400 }
            })
        });

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            return res.status(response.status).json({
                ok: false,
                configured: true,
                quota: dailyQuota,
                reply: data?.error?.message || 'AI रिस्पॉन्स में त्रुटि आई। कृपया फिर से प्रयास करें।'
            });
        }

        let replyText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'कोई जवाब प्राप्त नहीं हुआ।';
        // Extra safety cleanup to strip any accidental markdown symbols
        replyText = replyText.replace(/[*#>`]+/g, '').replace(/\n{3,}/g, '\n\n').trim();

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
            reply: 'Gemini API से जुड़ने में नेटवर्क त्रुटि आई।'
        });
    }
}
