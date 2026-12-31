const { createHmac } = require('node:crypto')

// The forwarder relays this JSON object to Wibi. Sign the wire representation
// of Baileys values (including Buffers and protobuf types), not live objects.
function webhookEvent(type, body, instanceKey, token) {
    const original = { type, body, instanceKey }
    if (
        type !== 'message' ||
        instanceKey !== 'wibifix_whatsapp' ||
        typeof token !== 'string' ||
        !token.trim()
    )
        return original

    const event = JSON.parse(JSON.stringify(original))
    const at = Math.floor(Date.now() / 1000)
    const mac = createHmac('sha256', token)
        .update(`wibi.whatsapp.inbound.v1\n${at}\n`, 'utf8')
        .update(JSON.stringify(event), 'utf8')
        .digest('hex')
    event.wibiProof = { v: 1, at, mac }
    return event
}

module.exports = { webhookEvent }
