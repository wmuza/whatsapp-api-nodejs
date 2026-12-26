// WhatsApp messages are handled one after the other. If handling one of them
// never ends, the connection still says "open", but nothing new comes through
// until WhatsApp itself drops the line (about 50 minutes on 26 December 2026).
// This notices it and says when to connect again: waiting messages are then
// delivered again.
const CHECK_EVERY_MS = 30 * 1000
const STUCK_AFTER_MS = 90 * 1000
const LONGEST_WAIT_MS = 5 * 60 * 1000

class ConnectionWatch {
    sock = null
    openedAt = 0
    doneSock = null
    probeStartedAt = null
    forcedInARow = 0

    constructor(now = Date.now) {
        this.now = now
    }

    opened(sock) {
        this.sock = sock
        this.openedAt = this.now()
        this.probeStartedAt = null
    }

    // WhatsApp says that everything that waited for us has been handled. It can
    // say so just before or just after the connection is reported as open.
    waitingMessagesDone(sock) {
        this.doneSock = sock
    }

    closed() {
        this.sock = null
        this.probeStartedAt = null
    }

    // How long something may take. Longer each time in a row, so a problem that
    // a new connection does not solve never turns into a reconnect loop.
    patience() {
        return Math.min(
            STUCK_AFTER_MS * 2 ** this.forcedInARow,
            LONGEST_WAIT_MS
        )
    }

    // Joins the queue of messages. If our turn never comes, the queue is stuck.
    probe() {
        const sock = this.sock
        const queue = sock?.messageMutex
        if (!queue?.mutex || this.probeStartedAt !== null) return
        this.probeStartedAt = this.now()
        queue
            .mutex(async () => {})
            .then(() => {
                if (this.sock === sock) this.probeStartedAt = null
            })
            .catch(() => {})
    }

    // Returns the reason to connect again, or null when all is well.
    check() {
        if (!this.sock) return null
        const now = this.now()
        const patience = this.patience()
        const waitingDone = this.doneSock === this.sock

        if (
            this.probeStartedAt !== null &&
            now - this.probeStartedAt >= patience
        )
            return this.reconnect('message_queue_stuck')
        if (!waitingDone && now - this.openedAt >= patience)
            return this.reconnect('waiting_messages_not_finished')

        if (waitingDone && this.probeStartedAt === null) this.forcedInARow = 0
        this.probe()
        return null
    }

    reconnect(reason) {
        this.forcedInARow++
        this.closed()
        return reason
    }
}

module.exports = {
    CHECK_EVERY_MS,
    LONGEST_WAIT_MS,
    STUCK_AFTER_MS,
    ConnectionWatch,
}
