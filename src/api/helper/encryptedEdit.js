const { createDecipheriv, hkdfSync } = require('crypto')
const { jidNormalizedUser, normalizeMessageContent, proto } = require('baileys')

const { MESSAGE_EDIT } = proto.Message.SecretEncryptedMessage.SecretEncType
const REMEMBERED = 5000
const TAG_LENGTH = 16

// WhatsApp encrypts most edits with a secret that came with the first message.
// Baileys 7.0.0-rc13 does not read those (7.3.1 does, the same way as here), so the
// secrets are kept in memory: an edit is only possible for about 15 minutes.
class MessageSecrets {
    secrets = new Map()

    remember(messages) {
        for (const { key, message } of messages) {
            const secret =
                message?.messageContextInfo?.messageSecret ||
                normalizeMessageContent(message)?.messageContextInfo
                    ?.messageSecret
            if (!key?.id || secret?.length !== 32) continue
            // An edit carries a secret of its own, under its own id
            this.secrets.set(`${!!key.fromMe}|${key.id}`, secret)
            if (this.secrets.size > REMEMBERED)
                this.secrets.delete(this.secrets.keys().next().value)
        }
    }

    get(key) {
        return this.secrets.get(`${!!key.fromMe}|${key.id}`)
    }
}

function open(secret, messageId, author, editor, { encIv, encPayload }) {
    const info = messageId + author + editor + 'Message Edit'
    const key = hkdfSync('sha256', secret, Buffer.alloc(32), info, 32)
    const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), encIv)
    decipher.setAuthTag(encPayload.subarray(-TAG_LENGTH))
    return Buffer.concat([
        decipher.update(encPayload.subarray(0, -TAG_LENGTH)),
        decipher.final(),
    ])
}

function isEncryptedEdit(msg) {
    return (
        normalizeMessageContent(msg.message)?.secretEncryptedMessage
            ?.secretEncType === MESSAGE_EDIT
    )
}

// The edit as if it had not been encrypted, or null when it cannot be read. Only the
// writer of a message can edit it, so both names in the key are the same person,
// who may be known by phone number and by linked ID.
function readEncryptedEdit(msg, secrets, me) {
    const edit = normalizeMessageContent(msg.message).secretEncryptedMessage
    const id = edit.targetMessageKey?.id
    const secret = id && secrets.get({ fromMe: msg.key.fromMe, id })
    if (!secret || edit.encIv?.length !== 12) return null
    if (!(edit.encPayload?.length > TAG_LENGTH)) return null

    const names = (
        msg.key.fromMe
            ? [me?.lid, me?.id]
            : [msg.key.remoteJid, msg.key.remoteJidAlt]
    )
        .filter(Boolean)
        .map(jidNormalizedUser)
    for (const author of names) {
        for (const editor of names) {
            try {
                const message = proto.Message.decode(
                    open(secret, id, author, editor, edit)
                )
                const change = message.protocolMessage
                if (!change || (change.key?.id && change.key.id !== id))
                    return null
                change.key = { ...change.key, id }
                return { ...msg, message }
            } catch {
                // not these names, try the next
            }
        }
    }
    return null
}

// The phone can put the secret of a message we typed there beside the message instead
// of in it, and Baileys 7.0.0-rc13 then loses it while unpacking.
function keepSecretsFromPhone(Message = proto.Message) {
    if (Message.decode.keepsSecrets) return
    const decode = Message.decode
    Message.decode = function (...args) {
        const decoded = decode.apply(this, args)
        const inner = decoded.deviceSentMessage?.message
        const messageSecret = decoded.messageContextInfo?.messageSecret
        if (
            inner &&
            messageSecret?.length &&
            !inner.messageContextInfo?.messageSecret?.length
        ) {
            inner.messageContextInfo = {
                ...inner.messageContextInfo,
                messageSecret,
            }
        }
        return decoded
    }
    Message.decode.keepsSecrets = true
}

module.exports = {
    MessageSecrets,
    isEncryptedEdit,
    keepSecretsFromPhone,
    readEncryptedEdit,
}
