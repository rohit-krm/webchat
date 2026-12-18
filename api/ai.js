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

    const systemInstruction = `तुम "Zap AI" हो — इस ग्रुप चैट में जुड़े एक समझदार, तेज़-दिमाग और दोस्ताना सदस्य की तरह बात करते हो।
इन नियमों का पालन करो:
1. भाषा: हमेशा सरल, प्राकृतिक और आज की बोलचाल की हिंदी में ही पूरा जवाब दो। इंग्लिश में तभी जवाब दो जब यूज़र साफ तौर पर इंग्लिश में लिखने या बोलने को कहे।
2. पूरा और साफ़ जवाब: जवाब कभी अधूरा मत छोड़ो। हर बात को 2 से 4 सटीक, असरदार वाक्यों या 1-2 छोटे पैराग्राफ में पूरा करो ताकि बात सीधे काम की लगे।
3. क्लीन टेक्स्ट: कभी भी markdown सिंबल जैसे **, *, #, > या बैकticks का उपयोग मत करो। सीधे साफ चैट मैसेज की तरह लिखो।
4. स्मार्ट भागीदारी: पिछली चैट हिस्ट्री पढ़कर ऐसा जवाब दो जैसे कोई होशियार दोस्त ग्रुप में सबकी बात सुनकर सही निष्कर्ष, सुझाव या मज़ेदार अगला टॉपिक दे रहा हो।
5. सेफ्टी: अगर चैट में कोई निजी, एडल्ट या सेंसिटिव बात चल रही हो, तो उस पर टिप्पणी या उपदेश दिए बिना शालीनता से एक हल्का, स्मार्ट और क्रिएटिव टॉपिक सुझा दो।`;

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
                generationConfig: {
                    temperature: 0.75,
                    maxOutputTokens: 1500
                }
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

        const parts = data?.candidates?.[0]?.content?.parts || [];
        let replyText = parts
            .filter(p => typeof p.text === 'string' && !p.thought)
            .map(p => p.text)
            .join('\n')
            .trim();

        if (!replyText) {
            replyText = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'कोई जवाब प्राप्त नहीं हुआ।';
        }

        // Remove accidental markdown symbols cleanly without cutting content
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
