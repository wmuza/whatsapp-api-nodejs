/* global beforeEach, afterEach */
process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent'

const assert = require('assert')
const { createCipheriv, hkdfSync, randomBytes } = require('crypto')
const { EventEmitter } = require('events')
const http = require('http')
const { proto } = require('baileys')
const config = require('../src/config/config')
const { messageChange } = require('../src/api/helper/messageChange')
const { WhatsAppInstance } = require('../src/api/class/instance')

const { Type } = proto.Message.ProtocolMessage
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const about = (type, extra = {}, id = 'CHANGE1', over = {}) => ({
    key: { remoteJid: '1@s.whatsapp.net', fromMe: false, id, ...over },
    messageTimestamp: Math.floor(Date.now() / 1000),
    // Through the real wire format, so numbers and types are what WhatsApp gives
    message: proto.Message.decode(
        proto.Message.encode({
            protocolMessage: { type, key: { id: 'FIRST1' }, ...extra },
        }).finish()
    ),
})
const deleted = (...args) => about(Type.REVOKE, {}, ...args)
const edited = (editedMessage, ...args) =>
    about(
        Type.MESSAGE_EDIT,
        { editedMessage, timestampMs: 1798648000500 },
        ...args
    )

const secret = randomBytes(32)
const LID = '44@lid'
const typed = (over = {}, message = { conversation: 'old' }) => ({
    key: {
        remoteJid: LID,
        remoteJidAlt: '1@s.whatsapp.net',
        fromMe: false,
        id: 'FIRST1',
        ...over,
    },
    messageTimestamp: Math.floor(Date.now() / 1000),
    message: { ...message, messageContextInfo: { messageSecret: secret } },
})
const encrypted = (writer, over = {}) => {
    const info = `FIRST1${writer}${writer}Message Edit`
    const key = Buffer.from(
        hkdfSync('sha256', secret, Buffer.alloc(32), info, 32)
    )
    const encIv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', key, encIv)
    const plain = proto.Message.encode(
        edited({ conversation: 'new' }).message
    ).finish()
    const encPayload = Buffer.concat([
        cipher.update(plain),
        cipher.final(),
        cipher.getAuthTag(),
    ])
    return {
        ...typed({ id: 'CHANGE1', ...over }),
        message: {
            secretEncryptedMessage: {
                targetMessageKey: { id: 'FIRST1' },
                encPayload,
                encIv,
                secretEncType: 2,
            },
            messageContextInfo: { messageSecret: randomBytes(32) },
        },
    }
}

describe('messageChange', () => {
    it('reads a delete for everyone', () => {
        const change = messageChange(deleted())
        assert.strictEqual(change.kind, 'deleted')
        assert.strictEqual(change.messageId, 'FIRST1')
        assert.strictEqual(change.key.fromMe, false)
    })

    it('reads an edit', () => {
        const change = messageChange(edited({ conversation: 'new' }))
        assert.strictEqual(change.kind, 'edited')
        assert.strictEqual(change.text, 'new')
        assert.strictEqual(change.isCaption, false)
        assert.strictEqual(change.changedAt, 1798648000.5)
        const long = { extendedTextMessage: { text: 'new link' } }
        assert.strictEqual(messageChange(edited(long)).text, 'new link')
    })

    it('reads an edit that is wrapped, as WhatsApp does', () => {
        const msg = edited({ conversation: 'new' })
        msg.message = { editedMessage: { message: msg.message } }
        assert.strictEqual(messageChange(msg).text, 'new')
    })

    it('reads an edited caption', () => {
        const change = messageChange(edited({ imageMessage: { caption: 'c' } }))
        assert.strictEqual(change.text, 'c')
        assert.strictEqual(change.isCaption, true)
    })

    it('leaves everything else alone', () => {
        const key = { remoteJid: '1@s.whatsapp.net', id: 'A' }
        assert.strictEqual(
            messageChange({ key, message: { conversation: 'hi' } }),
            null
        )
        assert.strictEqual(messageChange(about(Type.EPHEMERAL_SETTING)), null)
        const status = { remoteJid: 'status@broadcast' }
        assert.strictEqual(messageChange(deleted('X', status)), null)
        assert.strictEqual(
            messageChange(deleted('X', { remoteJid: '1@g.us' })),
            null
        )
    })
})

describe('deleted and edited messages', () => {
    let server, inst, ev, posts, answers
    const before = { url: config.messageChangeUrl, token: config.token }

    beforeEach(async () => {
        posts = []
        answers = []
        server = http.createServer((req, res) => {
            let body = ''
            req.on('data', (part) => (body += part))
            req.on('end', () => {
                posts.push({
                    body: JSON.parse(body),
                    authorization: req.headers.authorization,
                })
                res.statusCode = answers.shift() || 200
                res.end()
            })
        })
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
        config.messageChangeUrl = `http://127.0.0.1:${server.address().port}/`
        config.token = 'made-up'

        inst = new WhatsAppInstance('line', true, 'http://webhook.invalid')
        inst.retryDelays = [1, 1]
        inst.webhooks = []
        inst.axiosInstance = {
            post: async (_, data) => inst.webhooks.push(data),
        }
        ev = new EventEmitter()
        inst.instance.sock = { ev, ws: new EventEmitter() }
        inst.setHandler()
    })
    afterEach(() => {
        config.messageChangeUrl = before.url
        config.token = before.token
        server.close()
    })
    const receive = async (msg, type = 'notify') => {
        ev.emit('messages.upsert', { messages: [msg], type })
        await settle(60)
    }

    it('go to Wibi with the token, not to the webhook', async () => {
        await receive(edited({ conversation: 'new' }))
        assert.strictEqual(posts.length, 1)
        assert.strictEqual(posts[0].authorization, 'Bearer made-up')
        assert.strictEqual(posts[0].body.instanceKey, 'line')
        assert.strictEqual(posts[0].body.text, 'new')
        assert.strictEqual(inst.webhooks.length, 0)
        assert.strictEqual(inst.health.delivered, 0)
        assert.strictEqual(inst.health.changes.edited, 1)
    })

    it('are passed on once, also when they arrive during a reconnect', async () => {
        await receive(deleted(), 'append')
        await receive(deleted())
        assert.strictEqual(posts.length, 1)
        assert.strictEqual(inst.health.changes.deleted, 1)
    })

    it('are tried again while the message is not saved yet', async () => {
        answers = [404, 502]
        await receive(deleted())
        assert.strictEqual(posts.length, 3)
        assert.strictEqual(inst.health.changes.deleted, 1)
        assert.strictEqual(inst.health.changes.failed, 0)
    })

    it('are counted when Wibi refuses them', async () => {
        answers = [401]
        await receive(deleted())
        assert.strictEqual(posts.length, 1)
        assert.strictEqual(inst.health.changes.failed, 1)
        assert.strictEqual(inst.health.changes.last_failed_reason, '401')
    })

    it('encrypted: are read with the secret of the first message', async () => {
        for (const writer of [LID, '1@s.whatsapp.net']) {
            posts = []
            await receive(typed())
            await receive(encrypted(writer, { id: `CHANGE${writer[0]}` }))
            assert.strictEqual(posts.length, 1)
            assert.strictEqual(posts[0].body.text, 'new')
            assert.strictEqual(posts[0].body.messageId, 'FIRST1')
            assert.strictEqual(posts[0].body.kind, 'edited')
        }
    })

    it('encrypted: also what this API sent, edited on the phone', async () => {
        inst.instance.sock.user = {
            id: '9:52@s.whatsapp.net',
            lid: '99:52@lid',
        }
        await receive(typed({ fromMe: true, id: 'FIRST1' }), 'append')
        await receive(encrypted('99@lid', { fromMe: true }))
        assert.strictEqual(posts[0].body.text, 'new')
        assert.strictEqual(posts[0].body.key.fromMe, true)
    })

    it('encrypted: are counted when they cannot be read', async () => {
        await receive(encrypted(LID))
        await receive(typed())
        await receive(encrypted('7@lid', { id: 'CHANGE2' }))
        assert.strictEqual(posts.length, 0)
        assert.strictEqual(inst.health.changes.unreadable, 2)
        assert.strictEqual(inst.webhooks.length, 1)
    })

    it('the secret beside a message from our phone is kept', () => {
        const wire = proto.Message.encode({
            deviceSentMessage: { message: { conversation: 'old' } },
            messageContextInfo: { messageSecret: secret },
        }).finish()
        const inner = proto.Message.decode(wire).deviceSentMessage.message
        assert.deepStrictEqual(
            Buffer.from(inner.messageContextInfo.messageSecret),
            secret
        )
        assert.strictEqual(inner.conversation, 'old')
    })

    it('do not stop normal messages', async () => {
        await receive({
            key: { remoteJid: '1@s.whatsapp.net', fromMe: false, id: 'N1' },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: { conversation: 'hello' },
        })
        assert.strictEqual(posts.length, 0)
        assert.strictEqual(inst.webhooks.length, 1)
    })
})
