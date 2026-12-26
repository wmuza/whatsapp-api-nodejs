process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent'

const assert = require('assert')
const { EventEmitter } = require('events')
const { WhatsAppInstance } = require('../src/api/class/instance')
const {
    LONGEST_WAIT_MS,
    STUCK_AFTER_MS,
    ConnectionWatch,
} = require('../src/api/helper/connectionWatch')

const settle = () => new Promise((resolve) => setImmediate(resolve))

// One at a time, like the queue inside Baileys
function queue() {
    let last = Promise.resolve()
    return {
        mutex(work) {
            const run = last.then(work)
            last = run.catch(() => {})
            return run
        },
    }
}

function clock() {
    const c = { ms: 1000000 }
    c.now = () => c.ms
    return c
}

function openWatch({ done = true } = {}) {
    const time = clock()
    const watch = new ConnectionWatch(time.now)
    const sock = { messageMutex: queue() }
    watch.opened(sock)
    if (done) watch.waitingMessagesDone(sock)
    return { time, watch, sock }
}

describe('a connection that stops passing on messages', () => {
    it('is left alone while messages come through', async () => {
        const { time, watch } = openWatch()
        for (let i = 0; i < 200; i++) {
            assert.strictEqual(watch.check(), null)
            await settle()
            time.ms += 30000
        }
    })

    it('is noticed when handling one message never ends', async () => {
        const { time, watch, sock } = openWatch()
        assert.strictEqual(watch.check(), null)
        await settle()
        sock.messageMutex.mutex(() => new Promise(() => {}))
        time.ms += 30000
        assert.strictEqual(watch.check(), null)
        await settle()
        time.ms += STUCK_AFTER_MS - 1
        assert.strictEqual(watch.check(), null)
        time.ms += 1
        assert.strictEqual(watch.check(), 'message_queue_stuck')
        assert.strictEqual(watch.check(), null, 'told once per connection')
    })

    it('is left alone when a slow message ends in time', async () => {
        const { time, watch, sock } = openWatch()
        let finish
        sock.messageMutex.mutex(() => new Promise((r) => (finish = r)))
        await settle()
        watch.check()
        time.ms += 60000
        assert.strictEqual(watch.check(), null)
        finish()
        await settle()
        time.ms += 60000
        assert.strictEqual(watch.check(), null)
    })

    it('is noticed when the waiting messages never finish', () => {
        const { time, watch } = openWatch({ done: false })
        time.ms += STUCK_AFTER_MS - 1
        assert.strictEqual(watch.check(), null)
        time.ms += 1
        assert.strictEqual(watch.check(), 'waiting_messages_not_finished')
    })

    it('waits longer each time in a row, and starts afresh when well', async () => {
        const time = clock()
        const watch = new ConnectionWatch(time.now)
        const waits = []
        for (let i = 0; i < 5; i++) {
            watch.opened({ messageMutex: queue() })
            let waited = 0
            while (!watch.check()) {
                await settle()
                time.ms += 30000
                waited += 30000
            }
            waits.push(waited)
        }
        assert.deepStrictEqual(waits, [90000, 180000, 300000, 300000, 300000])
        assert.strictEqual(Math.max(...waits), LONGEST_WAIT_MS)
        const sock = { messageMutex: queue() }
        watch.waitingMessagesDone(sock)
        watch.opened(sock)
        watch.check()
        await settle()
        assert.strictEqual(watch.patience(), STUCK_AFTER_MS)
    })

    it('says nothing while disconnected', () => {
        const { time, watch } = openWatch({ done: false })
        watch.closed()
        time.ms += 3600000
        assert.strictEqual(watch.check(), null)
    })
})

describe('connecting again', () => {
    function instance() {
        const time = clock()
        const inst = new WhatsAppInstance(
            'test',
            true,
            'http://webhook.invalid'
        )
        inst.watch = new ConnectionWatch(time.now)
        inst.startWatch = () => {}
        inst.inits = 0
        inst.init = async () => {
            inst.inits++
        }
        const ev = new EventEmitter()
        const sock = {
            ev,
            ws: new EventEmitter(),
            messageMutex: queue(),
            ends: 0,
            end: async (error) => {
                sock.ends++
                ev.emit('connection.update', {
                    connection: 'close',
                    lastDisconnect: { error },
                })
            },
        }
        inst.instance.sock = sock
        inst.setHandler()
        return { inst, sock, ev, time }
    }

    it('asks WhatsApp with a time limit', () => {
        const { inst } = instance()
        assert.ok(inst.socketConfig.defaultQueryTimeoutMs > 0)
    })

    it('closes the stuck line, connects again and counts it', async () => {
        const { inst, sock, ev, time } = instance()
        ev.emit('connection.update', { connection: 'open' })
        ev.emit('connection.update', { receivedPendingNotifications: true })
        sock.messageMutex.mutex(() => new Promise(() => {}))
        await inst.checkConnection()
        time.ms += STUCK_AFTER_MS
        await inst.checkConnection()
        await settle()
        assert.strictEqual(sock.ends, 1)
        assert.strictEqual(inst.inits, 1)
        assert.strictEqual(inst.health.forced_reconnects, 1)
        assert.strictEqual(
            inst.health.last_forced_reason,
            'message_queue_stuck'
        )
        assert.strictEqual(inst.health.last_close_code, 408)
    })

    it('does not touch a healthy line', async () => {
        const { inst, sock, ev, time } = instance()
        ev.emit('connection.update', { connection: 'open' })
        ev.emit('connection.update', { receivedPendingNotifications: true })
        for (let i = 0; i < 20; i++) {
            await inst.checkConnection()
            await settle()
            time.ms += 30000
        }
        assert.strictEqual(sock.ends, 0)
        assert.strictEqual(inst.inits, 0)
        assert.strictEqual(inst.health.forced_reconnects, 0)
    })
})
