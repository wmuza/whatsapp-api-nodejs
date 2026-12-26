process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent'

const assert = require('assert')
const { EventEmitter } = require('events')
const pino = require('pino')
const { WhatsAppInstance } = require('../src/api/class/instance')

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms))

const message = (id) => ({
    key: { remoteJid: '1@s.whatsapp.net', fromMe: false, id },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { conversation: 'hello' },
})

describe('messages received just before the line closes', () => {
    let makeEventBuffer
    before(async () => {
        ;({ makeEventBuffer } = await import(
            'baileys/lib/Utils/event-buffer.js'
        ))
    })

    // The real event buffer of Baileys, closed the way Baileys closes it
    function instance() {
        const inst = new WhatsAppInstance(
            'test',
            true,
            'http://webhook.invalid'
        )
        inst.startWatch = () => {}
        inst.replacedWaitMs = 30
        inst.inits = 0
        inst.init = async () => {
            inst.inits++
        }
        inst.sent = []
        inst.postMs = 0
        inst.axiosInstance = {
            post: async (_, data) => {
                await settle(inst.postMs)
                if (data.type === 'message') inst.sent.push(data.body.key.id)
            },
        }
        const ev = makeEventBuffer(pino({ level: 'silent' }))
        let closed = false
        const sock = {
            ev,
            ws: new EventEmitter(),
            end: async (error) => {
                if (closed) return
                closed = true
                ev.emit('connection.update', {
                    connection: 'close',
                    lastDisconnect: { error },
                })
                ev.removeAllListeners('connection.update')
                ev.destroy()
            },
        }
        inst.instance.sock = sock
        inst.setHandler()
        return { inst, sock, ev }
    }
    const code = (statusCode) =>
        Object.assign(new Error('closed'), { output: { statusCode } })
    const receive = (ev, id) =>
        ev.emit('messages.upsert', { messages: [message(id)], type: 'append' })

    it('are passed on, not thrown away', async () => {
        const { inst, sock, ev } = instance()
        ev.buffer()
        receive(ev, 'A')
        receive(ev, 'B')
        assert.deepStrictEqual(inst.sent, [])
        await sock.end(code(428))
        await settle(5)
        assert.deepStrictEqual(inst.sent.sort(), ['A', 'B'])
        assert.strictEqual(inst.inits, 1)
    })

    it('are passed on when they cannot be marked as read any more', async () => {
        const config = require('../src/config/config')
        const before = config.markMessagesRead
        config.markMessagesRead = true
        try {
            const { inst, sock, ev } = instance()
            sock.readMessages = async () => {
                throw new Error('Connection Closed')
            }
            ev.buffer()
            receive(ev, 'A')
            await sock.end(code(428))
            await settle(5)
            assert.deepStrictEqual(inst.sent, ['A'])
        } finally {
            config.markMessagesRead = before
        }
    })

    it('another copy took the line: waits before taking it back', async () => {
        const { inst, sock, ev } = instance()
        ev.buffer()
        receive(ev, 'A')
        await sock.end(code(440))
        await settle(5)
        assert.deepStrictEqual(inst.sent, ['A'])
        assert.strictEqual(inst.inits, 0)
        await settle(40)
        assert.strictEqual(inst.inits, 1)
    })

    it('a shutdown finishes them and does not connect again', async () => {
        const { inst, ev } = instance()
        inst.postMs = 150
        ev.buffer()
        receive(ev, 'A')
        assert.strictEqual(await inst.stop(), true)
        assert.deepStrictEqual(inst.sent, ['A'])
        assert.strictEqual(inst.inits, 0)
    })

    it('a shutdown does not wait for ever', async () => {
        const { inst, ev } = instance()
        inst.postMs = 5000
        receive(ev, 'A')
        const start = Date.now()
        assert.strictEqual(await inst.stop(200), false)
        assert.ok(Date.now() - start < 1000)
    })

    it('a shutdown while waiting to take the line back stays away', async () => {
        const { inst, sock } = instance()
        await sock.end(code(440))
        await inst.stop(0)
        await settle(60)
        assert.strictEqual(inst.inits, 0)
    })
})
