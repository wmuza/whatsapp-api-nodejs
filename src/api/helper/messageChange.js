const { normalizeMessageContent, proto } = require('baileys')

const { REVOKE, MESSAGE_EDIT } = proto.Message.ProtocolMessage.Type
const CAPTIONED = ['imageMessage', 'videoMessage', 'documentMessage']

function seconds(timestamp) {
    return Number(timestamp?.toNumber ? timestamp.toNumber() : timestamp) || 0
}

function newWords(message) {
    const content = normalizeMessageContent(message)
    const file = CAPTIONED.map((type) => content?.[type]).find(Boolean)
    if (file) return { text: file.caption || '', isCaption: true }
    return {
        text: content?.extendedTextMessage?.text || content?.conversation || '',
        isCaption: false,
    }
}

// A delete for everyone and an edit come in as a message of their own that names
// the message it is about. Its key says who did it. Gives null for anything else.
function messageChange(msg) {
    const change = normalizeMessageContent(msg.message)?.protocolMessage
    if (!change?.key?.id) return null
    if (!/@(s\.whatsapp\.net|lid)$/.test(msg.key?.remoteJid || '')) return null

    const report = {
        key: msg.key,
        messageId: change.key.id,
        changedAt: seconds(msg.messageTimestamp),
    }
    if (change.type === REVOKE) return { kind: 'deleted', ...report }
    if (change.type !== MESSAGE_EDIT) return null

    return {
        kind: 'edited',
        ...report,
        changedAt: seconds(change.timestampMs) / 1000 || report.changedAt,
        ...newWords(change.editedMessage),
    }
}

module.exports = { messageChange }
