process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent'

const assert = require('assert')
const { EventEmitter } = require('events')
const { WhatsAppInstance } = require('../src/api/class/instance')
const {
    LATE_MESSAGE_MAX_AGE_SECONDS,
    selectMessages,
} = require('../src/api/helper/webhookDelivery')

const now = () => Math.floor(Date.now() / 1000)

function message(id, extra = {}) {
    return {
        key: {
            remoteJid: '27820000000@s.whatsapp.net',
            fromMe: false,
            id,
            ...extra.key,
        },
        messageTimestamp: extra.t ?? now(),
        message:
            'message' in extra
                ? extra.message
                : { conversation: 'made-up text' },
        ...(extra.stub || {}),
    }
}

// A real instance with a fake WhatsApp socket and a fake webhook.
function fakeInstance(answers = []) {
    const posts = []
    const inst = new WhatsAppInstance('test', true, 'http://webhook.invalid')
    inst.retryDelays = [1, 1]
    inst.axiosInstance = {
        post: async (_, data) => {
            const answer = answers.shift()
            if (answer) throw answer
            posts.push(data)
        },
    }
    const ev = new EventEmitter()
    inst.instance.sock = { ev, ws: new EventEmitter() }
    inst.setHandler()
    const receive = async (type, ...messages) => {
        ev.emit('messages.upsert', { type, messages })
        await new Promise((resolve) => setTimeout(resolve, 30))
    }
    return { inst, posts, receive }
}

const status = (code) =>
    Object.assign(new Error('x'), { response: { status: code } })
const network = (code) => Object.assign(new Error('x'), { code })

describe('messages reach the webhook', () => {
    it('passes on a normal message once', async () => {
        const { inst, posts, receive } = fakeInstance()
        await receive('notify', message('A1'))
        await receive('append', message('A1'))
        assert.strictEqual(posts.length, 1)
        assert.strictEqual(posts[0].type, 'message')
        assert.strictEqual(posts[0].instanceKey, 'test')
        assert.strictEqual(inst.health.delivered, 1)
        assert.strictEqual(inst.health.late, 0)
    })

    it('passes on messages that waited during a reconnect', async () => {
        const { inst, posts, receive } = fakeInstance()
        await receive(
            'append',
            message('B1', { t: now() - 90 }),
            message('B2', { t: { toNumber: () => now() - 60 } })
        )
        assert.deepStrictEqual(
            posts.map((p) => p.body.key.id),
            ['B1', 'B2']
        )
        assert.strictEqual(inst.health.late, 2)
    })

    it('passes on what a person sent from the phone, not what this API sent', async () => {
        const { posts, receive } = fakeInstance()
        await receive(
            'append',
            message('A5PHONE', { key: { fromMe: true } }),
            message('3EB0API', { key: { fromMe: true } })
        )
        assert.deepStrictEqual(
            posts.map((p) => p.body.key.id),
            ['A5PHONE']
        )
    })

    it('leaves out old messages, status updates and history', () => {
        const old = message('C1', {
            t: now() - LATE_MESSAGE_MAX_AGE_SECONDS - 60,
        })
        const story = message('C2', { key: { remoteJid: 'status@broadcast' } })
        const noTime = message('C3', { t: 0 })
        assert.deepStrictEqual(
            selectMessages('append', [old, story, noTime]),
            []
        )
        assert.deepStrictEqual(selectMessages('prepend', [message('C4')]), [])
    })

    it('counts a message it cannot read, and passes it on when it comes again', async () => {
        const { inst, posts, receive } = fakeInstance()
        const stub = {
            messageStubType: 2,
            messageStubParameters: ['No session'],
        }
        await receive('notify', message('D1', { message: null, stub }))
        assert.strictEqual(posts.length, 0)
        assert.strictEqual(inst.health.unreadable, 1)
        const waiting = async () =>
            (await inst.getInstanceDetail('test')).health.unreadable_waiting
        assert.strictEqual((await waiting()).length, 1)
        await receive('notify', message('D1'))
        assert.strictEqual(posts.length, 1)
        assert.strictEqual((await waiting()).length, 0)
    })
})

describe('webhook tries again', () => {
    it('when the webhook cannot be reached', async () => {
        const { inst, posts, receive } = fakeInstance([
            network('ECONNREFUSED'),
            status(503),
        ])
        await receive('notify', message('E1'))
        assert.strictEqual(posts.length, 1)
        assert.strictEqual(inst.health.retried, 2)
        assert.strictEqual(inst.health.failed, 0)
    })

    it('but not after an answer that may mean it was already saved', async () => {
        const { inst, posts, receive } = fakeInstance([status(500)])
        await receive('notify', message('F1'))
        assert.strictEqual(posts.length, 0)
        assert.strictEqual(inst.health.retried, 0)
        assert.strictEqual(inst.health.failed, 1)
        assert.strictEqual(inst.health.last_failed_reason, '500')
    })

    it('and gives up after the last delay', async () => {
        const down = () => network('ENOTFOUND')
        const { inst, posts, receive } = fakeInstance([down(), down(), down()])
        await receive('notify', message('G1'))
        assert.strictEqual(posts.length, 0)
        assert.strictEqual(inst.health.retried, 2)
        assert.strictEqual(inst.health.failed, 1)
        assert.strictEqual(inst.health.last_failed_reason, 'ENOTFOUND')
    })
})
