const { WAMessageStubType } = require('baileys')

// Messages that wait on WhatsApp's side while we reconnect arrive as 'append',
// the same type Baileys uses for the messages we send ourselves. This tells the
// two apart, so a customer's message is never dropped because of a reconnect.
const LATE_MESSAGE_MAX_AGE_SECONDS = 12 * 60 * 60
const RETRY_DELAYS_MS = [2000, 10000, 30000, 120000, 300000]
const REMEMBERED_IDS = 2000

// Errors where the webhook did not take the message, so trying again is safe.
const RETRY_CODES = [
    'ECONNREFUSED',
    'ECONNRESET',
    'EAI_AGAIN',
    'ENOTFOUND',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ETIMEDOUT',
]
const RETRY_STATUSES = [429, 503]

function toSeconds(timestamp) {
    if (timestamp === null || timestamp === undefined) return 0
    if (typeof timestamp === 'object' && 'toNumber' in timestamp)
        return timestamp.toNumber()
    return Number(timestamp) || 0
}

// WhatsApp delivered it, but it could not be decrypted
function isUnreadable(msg) {
    return (
        !msg?.message && msg?.messageStubType === WAMessageStubType.CIPHERTEXT
    )
}

// Ids starting with 3EB0 are messages sent through this API: the caller already
// has those.
function isLateMessage(msg, nowSeconds) {
    if (!msg?.key?.id || (!msg.message && !isUnreadable(msg))) return false
    if (msg.key.remoteJid === 'status@broadcast') return false
    if (msg.key.fromMe && msg.key.id.startsWith('3EB0')) return false
    const age = nowSeconds - toSeconds(msg.messageTimestamp)
    return age <= LATE_MESSAGE_MAX_AGE_SECONDS
}

function selectMessages(type, messages, nowSeconds = Date.now() / 1000) {
    if (type === 'notify') return messages
    if (type === 'append')
        return messages.filter((msg) => isLateMessage(msg, nowSeconds))
    return []
}

function shouldRetry(error) {
    if (error?.response) return RETRY_STATUSES.includes(error.response.status)
    return RETRY_CODES.includes(error?.code)
}

// Remembers the last ids passed on, so a message that WhatsApp delivers twice
// goes to the webhook once.
class SeenIds {
    ids = new Set()

    firstTime(key) {
        const id = `${key?.remoteJid}|${key?.id}`
        if (this.ids.has(id)) return false
        this.ids.add(id)
        if (this.ids.size > REMEMBERED_IDS)
            this.ids.delete(this.ids.values().next().value)
        return true
    }
}

// Messages in a personal chat that could not be decrypted and have not come back
// yet. Baileys asks the sender's phone for them again, usually within seconds.
class UnreadableMessages {
    waiting = new Map()

    add(key) {
        if (!key?.id || !/@(s\.whatsapp\.net|lid)$/.test(key.remoteJid || ''))
            return
        this.waiting.set(key.id, new Date().toISOString())
        if (this.waiting.size > REMEMBERED_IDS)
            this.waiting.delete(this.waiting.keys().next().value)
    }

    arrived(key) {
        this.waiting.delete(key?.id)
    }

    times() {
        return [...this.waiting.values()].slice(-20)
    }
}

// Counts and times only: no numbers, names or message text.
function newHealth() {
    return {
        started_at: new Date().toISOString(),
        last_open_at: null,
        last_close_at: null,
        last_close_code: null,
        reconnects: 0,
        // times we connected again because messages had stopped coming through
        forced_reconnects: 0,
        last_forced_at: null,
        last_forced_reason: null,
        last_message_at: null,
        last_delivered_at: null,
        delivered: 0,
        late: 0,
        unreadable: 0,
        last_unreadable_at: null,
        retried: 0,
        failed: 0,
        last_failed_at: null,
        last_failed_reason: null,
        // message types the webhook does not save (stickers, polls), with counts
        not_saved: {},
        // messages deleted for everyone or edited, passed on to Wibi
        changes: {
            deleted: 0,
            edited: 0,
            unreadable: 0,
            failed: 0,
            last_failed_reason: null,
        },
    }
}

module.exports = {
    LATE_MESSAGE_MAX_AGE_SECONDS,
    RETRY_DELAYS_MS,
    SeenIds,
    UnreadableMessages,
    isUnreadable,
    newHealth,
    selectMessages,
    shouldRetry,
}
