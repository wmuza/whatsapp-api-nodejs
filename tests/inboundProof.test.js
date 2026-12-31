/* global beforeEach, afterEach */
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent'

const assert = require('node:assert/strict')
const { createHmac } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { proto } = require('baileys')
const config = require('../src/config/config')
const { WhatsAppInstance } = require('../src/api/class/instance')
const { webhookEvent } = require('../src/api/helper/inboundProof')

const line = 'wibifix_whatsapp'
const token = 'invented-gateway-token'
const copy = (value) => JSON.parse(JSON.stringify(value))

// Simulate the two JSON hops. The receiver rebuilds the signed fields in
// this order before it normalizes remoteJid or enriches the incoming body.
function verify(delivery) {
    const { type, body, instanceKey, wibiProof } = copy(copy(delivery))
    const payload = JSON.stringify({ type, body, instanceKey })
    const mac = createHmac('sha256', token)
        .update('wibi.whatsapp.inbound.v1\n' + wibiProof.at + '\n' + payload)
        .digest('hex')
    assert.deepEqual(wibiProof, { v: 1, at: wibiProof.at, mac })
    assert.match(wibiProof.mac, /^[0-9a-f]{64}$/)
    assert(Number.isSafeInteger(wibiProof.at))
    assert(!JSON.stringify(delivery).includes(token))
}

function incoming() {
    return {
        key: {
            remoteJid: '44@lid',
            remoteJidAlt: '1@s.whatsapp.net',
            fromMe: false,
            id: 'SYNTHETIC1',
        },
        messageTimestamp: Math.floor(Date.now() / 1000),
        message: { conversation: 'Which areas do you cover?' },
    }
}

describe('Wibi inbound proof', () => {
    let instance, previous, posts, ev
    beforeEach(() => {
        previous = config.token
        config.token = token
        posts = []
        instance = new WhatsAppInstance(line, true, 'http://webhook.invalid')
        instance.retryDelays = [1, 1]
        instance.axiosInstance = {
            post: async (...args) => posts.push(args),
        }
        ev = new EventEmitter()
        instance.instance.sock = { ev, ws: new EventEmitter() }
        instance.setHandler()
    })
    afterEach(() => {
        config.token = previous
    })

    it('passes the original signed event, without credential headers or private fields in health', async () => {
        const msg = incoming()
        const since = Math.floor(Date.now() / 1000)
        ev.emit('messages.upsert', { type: 'notify', messages: [msg] })
        await Promise.all(instance.deliveries)
        assert.equal(posts.length, 1)
        assert.equal(posts[0].length, 2)
        const [path, event] = posts[0]
        assert.equal(path, '')
        assert.deepEqual(Object.keys(event), [
            'type',
            'body',
            'instanceKey',
            'wibiProof',
        ])
        assert.equal(event.instanceKey, line)
        assert.equal(event.type, 'message')
        assert.deepEqual(event.body.key, msg.key)
        assert.deepEqual(event.body.message, msg.message)
        assert(
            event.wibiProof.at >= since &&
                event.wibiProof.at <= Date.now() / 1000
        )
        verify(event)
        const health = JSON.stringify(instance.health)
        assert(!health.includes(event.wibiProof.mac))
        assert(!health.includes(token))
        assert.equal(instance.health.delivered, 1)
    })

    it('signs the serialized Baileys message, binary fields and Unicode exactly as forwarded', () => {
        const msg = incoming()
        msg.message = proto.Message.decode(
            proto.Message.encode({
                imageMessage: {
                    caption: 'Tāne’s fridge 🧊',
                    jpegThumbnail: Buffer.from([0, 128, 255]),
                },
            }).finish()
        )
        msg.mediaBuffer = Buffer.from([0, 254, 1])
        const event = webhookEvent('message', msg, line, token)
        assert.deepEqual(event.body, copy(msg))
        assert.deepEqual(event.body.mediaBuffer, {
            type: 'Buffer',
            data: [0, 254, 1],
        })
        assert.equal(
            event.body.message.imageMessage.caption,
            'Tāne’s fridge 🧊'
        )
        verify(event)
        assert(!('wibiProof' in msg))
    })

    it('keeps the original timestamp, content and proof across delivery retries', async () => {
        const msg = incoming()
        const before = copy(msg)
        instance.axiosInstance.post = async (_, event) => {
            posts.push(copy(event))
            msg.message.conversation = 'Changed later'
            config.token = 'different-invented-token'
            if (posts.length === 1)
                throw Object.assign(new Error('mock'), { code: 'ECONNREFUSED' })
            if (posts.length === 2)
                throw Object.assign(new Error('mock'), {
                    response: { status: 503 },
                })
        }
        assert.equal(await instance.deliverWebhook('message', msg, line), true)
        assert.equal(posts.length, 3)
        assert.deepEqual(posts[0].body, before)
        for (const event of posts) {
            assert.deepEqual(event, posts[0])
            verify(event)
        }
        assert.equal(instance.health.retried, 2)
        assert.equal(instance.health.delivered, 1)
        assert.equal(instance.health.failed, 0)
    })

    it('keeps other events, other lines and unconfigured delivery unchanged', async () => {
        const msg = incoming()
        for (const [type, key, credential] of [
            ['message', 'driving_school', token],
            ['message', line + '_other', token],
            ['call', line, token],
            ['message', line, ''],
            ['message', line, '  '],
            ['message', line, null],
        ]) {
            config.token = credential
            await instance.deliverWebhook(type, msg, key)
            assert.deepEqual(posts.pop(), [
                '',
                { type, body: msg, instanceKey: key },
            ])
        }
    })

    it('leaves edits and deletions on the existing dedicated change path', async () => {
        const changes = []
        instance.SendChange = (change) => changes.push(change)
        const { Type } = proto.Message.ProtocolMessage
        const messages = [Type.MESSAGE_EDIT, Type.REVOKE].map((type, i) => ({
            ...incoming(),
            key: { ...incoming().key, id: 'CHANGE' + i },
            message: {
                protocolMessage: {
                    type,
                    key: { id: 'SYNTHETIC1' },
                    ...(type === Type.MESSAGE_EDIT && {
                        editedMessage: { conversation: 'Corrected' },
                    }),
                },
            },
        }))
        ev.emit('messages.upsert', { type: 'notify', messages })
        await Promise.all(instance.deliveries)
        assert.deepEqual(
            changes.map((change) => change.kind),
            ['edited', 'deleted']
        )
        assert(changes.every((change) => !('wibiProof' in change)))
        assert.equal(posts.length, 0)
    })
})
