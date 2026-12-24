const { getContentType, normalizeMessageContent } = require('baileys')

const VIEW_ONCE = [
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
]

// What the webhook receiver knows how to save.
const SAVED_TYPES = [
    'conversation',
    'extendedTextMessage',
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'reactionMessage',
]

function mapLink(place) {
    const { degreesLatitude: lat, degreesLongitude: long } = place
    if (typeof lat !== 'number' || typeof long !== 'number') return ''
    return `https://maps.google.com/?q=${lat},${long}`
}

function locationText(place) {
    const parts = [place.name, place.address || place.caption, mapLink(place)]
    const known = parts.filter(Boolean)
    return known.length ? `Location: ${known.join(', ')}` : ''
}

function contactText(contact) {
    const numbers = [
        ...(contact.vcard || '').matchAll(/^.*TEL[^:\n]*:(.+)$/gim),
    ]
    const parts = [contact.displayName, ...numbers.map((n) => n[1].trim())]
    const known = parts.filter(Boolean)
    return known.length ? `Contact: ${known.join(', ')}` : ''
}

// Types without text or a file of their own, written out as text.
const AS_TEXT = {
    locationMessage: locationText,
    liveLocationMessage: locationText,
    contactMessage: contactText,
    contactsArrayMessage: (m) =>
        (m.contacts || []).map(contactText).filter(Boolean).join('\n'),
    buttonsResponseMessage: (m) => m.selectedDisplayText,
    templateButtonReplyMessage: (m) => m.selectedDisplayText,
    listResponseMessage: (m) => m.title,
    interactiveResponseMessage: (m) => m.body?.text,
}

function isViewOnce(message) {
    const inner = message?.ephemeralMessage?.message || message
    return VIEW_ONCE.some((type) => inner?.[type])
}

// WhatsApp wraps some messages in another one: a file with a caption, anything in
// a chat with disappearing messages, a photo in an album. The webhook receiver
// only knows the plain types, so it dropped those. This gives it the plain message.
function plainMessage(message) {
    // Not opened here, so it stays what the sender chose: seen once, on the phone
    if (isViewOnce(message)) {
        return {
            type: 'extendedTextMessage',
            message: {
                extendedTextMessage: {
                    text: 'View-once message (open it on the phone)',
                },
            },
        }
    }

    const content = normalizeMessageContent(message)
    const type = getContentType(content)

    if (type === 'ptvMessage') {
        const { ptvMessage, ...rest } = content
        return {
            type: 'videoMessage',
            message: { videoMessage: ptvMessage, ...rest },
        }
    }

    const text = AS_TEXT[type]?.(content[type])
    if (text) {
        return {
            type: 'extendedTextMessage',
            message: {
                extendedTextMessage: {
                    text,
                    contextInfo: content[type].contextInfo,
                },
            },
        }
    }

    return { type, message: content }
}

module.exports = { SAVED_TYPES, plainMessage }
