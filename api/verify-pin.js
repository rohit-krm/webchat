export default function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ ok: false, error: 'Method not allowed' });
    }

    const expectedPin = String(process.env.ZAP_ROOM_PIN || '').trim();
    if (!expectedPin) {
        return res.status(503).json({
            ok: false,
            error: 'Server PIN is not configured. Room creation is locked.'
        });
    }

    let body = req.body;
    if (typeof body === 'string') {
        try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    const providedPin = String(body?.pin || '').trim();

    if (providedPin && providedPin === expectedPin) {
        return res.status(200).json({ ok: true, configured: true });
    }
    return res.status(401).json({ ok: false, error: 'Incorrect PIN' });
}
