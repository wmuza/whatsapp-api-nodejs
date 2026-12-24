process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent'

const assert = require('assert')
const { EventEmitter } = require('events')
const { proto } = require('baileys')
const { WhatsAppInstance } = require('../src/api/class/instance')
const { plainMessage } = require('../src/api/helper/messageContent')

// The way it comes in: encoded by the sender's phone and decoded by Baileys.
const received = (message) =>
    proto.Message.decode(
        proto.Message.encode(proto.Message.fromObject(message)).finish()
    )
const read = (message) => plainMessage(received(message))

const pdf = {
    url: 'https://files.invalid/x',
    mimetype: 'application/pdf',
    fileName: 'made-up.pdf',
    caption: 'made-up caption',
}
const info = { messageSecret: Buffer.from('x') }

describe('messages inside another message', () => {
    it('a file with a caption', () => {
        const { type, message } = read({
            messageContextInfo: info,
            documentWithCaptionMessage: { message: { documentMessage: pdf } },
        })
        assert.strictEqual(type, 'documentMessage')
        assert.strictEqual(message.documentMessage.fileName, 'made-up.pdf')
        assert.strictEqual(message.documentMessage.caption, 'made-up caption')
    })

    it('anything in a chat with disappearing messages', () => {
        const text = read({
            ephemeralMessage: {
                message: { extendedTextMessage: { text: 'made-up text' } },
            },
        })
        assert.strictEqual(text.type, 'extendedTextMessage')
        assert.strictEqual(
            text.message.extendedTextMessage.text,
            'made-up text'
        )

        const file = read({
            ephemeralMessage: {
                message: {
                    documentWithCaptionMessage: {
                        message: { documentMessage: pdf },
                    },
                },
            },
        })
        assert.strictEqual(file.type, 'documentMessage')
    })

    it('a photo in an album', () => {
        const { type } = read({
            messageContextInfo: info,
            associatedChildMessage: {
                message: { imageMessage: { caption: 'made-up' } },
            },
        })
        assert.strictEqual(type, 'imageMessage')
    })

    it('a view-once photo is mentioned, never opened', () => {
        const { message } = read({
            viewOnceMessageV2: { message: { imageMessage: { url: 'x' } } },
        })
        assert.deepStrictEqual(Object.keys(message), ['extendedTextMessage'])
        assert.match(message.extendedTextMessage.text, /^View-once message/)
    })
})

describe('messages without text or a file', () => {
    const textOf = (message) => read(message).message.extendedTextMessage.text

    it('a location', () => {
        assert.strictEqual(
            textOf({
                locationMessage: {
                    degreesLatitude: -33.9,
                    degreesLongitude: 18.4,
                    name: 'Made-up Place',
                },
            }),
            'Location: Made-up Place, https://maps.google.com/?q=-33.9,18.4'
        )
    })

    it('one contact or more', () => {
        const contact = {
            displayName: 'Made Up',
            vcard: 'BEGIN:VCARD\r\nFN:Made Up\r\nitem1.TEL;waid=27820000000:+27 82 000 0000\r\nEND:VCARD',
        }
        const line = 'Contact: Made Up, +27 82 000 0000'
        assert.strictEqual(textOf({ contactMessage: contact }), line)
        assert.strictEqual(
            textOf({ contactsArrayMessage: { contacts: [contact, contact] } }),
            `${line}\n${line}`
        )
    })

    it('a tapped button', () => {
        assert.strictEqual(
            textOf({
                templateButtonReplyMessage: {
                    selectedId: '1',
                    selectedDisplayText: 'Yes',
                },
            }),
            'Yes'
        )
    })

    it('a round video is a video', () => {
        const { type, message } = read({ ptvMessage: { url: 'x' } })
        assert.strictEqual(type, 'videoMessage')
        assert.strictEqual(message.videoMessage.url, 'x')
    })
})

describe('what the webhook receives', () => {
    async function send(message) {
        const posts = []
        const inst = new WhatsAppInstance(
            'test',
            true,
            'http://webhook.invalid'
        )
        inst.axiosInstance = { post: async (_, data) => posts.push(data) }
        const ev = new EventEmitter()
        inst.instance.sock = { ev, ws: new EventEmitter() }
        inst.setHandler()
        const msg = {
            key: { remoteJid: '27820000000@s.whatsapp.net', id: 'A1' },
            messageTimestamp: Math.floor(Date.now() / 1000),
            message: received(message),
        }
        ev.emit('messages.upsert', { type: 'notify', messages: [msg] })
        await new Promise((resolve) => setTimeout(resolve, 30))
        return { inst, posts, msg }
    }

    it('plain messages are unchanged', async () => {
        const { posts, msg } = await send({ conversation: 'made-up text' })
        assert.strictEqual(posts.length, 1)
        assert.strictEqual(posts[0].body.message, msg.message)
    })

    it('the first message of a person in a group is passed on', async () => {
        const { posts } = await send({
            senderKeyDistributionMessage: { groupId: 'x' },
            extendedTextMessage: { text: 'made-up text' },
        })
        assert.strictEqual(posts.length, 1)
    })

    it('edits and deletes are still left out', async () => {
        assert.strictEqual(
            (await send({ protocolMessage: { type: 0 } })).posts.length,
            0
        )
        assert.strictEqual(
            (await send({ senderKeyDistributionMessage: { groupId: 'x' } }))
                .posts.length,
            0
        )
    })

    it('counts the types it does not save', async () => {
        const { inst } = await send({ stickerMessage: { url: 'x' } })
        assert.deepStrictEqual(inst.health.not_saved, { stickerMessage: 1 })
        const plain = await send({ conversation: 'made-up text' })
        assert.deepStrictEqual(plain.inst.health.not_saved, {})
    })
})
