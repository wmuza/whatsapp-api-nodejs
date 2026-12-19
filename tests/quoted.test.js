const assert = require('assert')
const { WhatsAppInstance } = require('../src/api/class/instance')

// sendTextMessage with a quote: checks the options passed to Baileys,
// with a fake socket (no WhatsApp connection needed).
function fakeInstance(messages = []) {
    const calls = []
    const inst = Object.create(WhatsAppInstance.prototype)
    inst.instance = {
        messages,
        sock: { sendMessage: async (...a) => { calls.push(a); return { key: { id: 'NEWID123' } } } },
    }
    inst.verifyId = async () => true
    return { inst, calls }
}

describe('quoted replies', () => {
    it('sends a plain message when no quote is given', async () => {
        const { inst, calls } = fakeInstance()
        const r = await inst.sendTextMessage('27820000000', 'hi')
        assert.strictEqual(calls[0][0], '27820000000@s.whatsapp.net')
        assert.deepStrictEqual(calls[0][1], { text: 'hi' })
        assert.strictEqual(calls[0][2], undefined)
        assert.strictEqual(r.key.id, 'NEWID123')
    })
    it('builds a minimal quoted message from id and text', async () => {
        const { inst, calls } = fakeInstance()
        await inst.sendTextMessage('27820000000', 'Noted', { id: '3EB0ABC123DEF', text: '1', fromMe: 'false' })
        const q = calls[0][2].quoted
        assert.deepStrictEqual(q.key, { remoteJid: '27820000000@s.whatsapp.net', id: '3EB0ABC123DEF', fromMe: false })
        assert.deepStrictEqual(q.message, { conversation: '1' })
    })
    it('marks our own message as fromMe', async () => {
        const { inst, calls } = fakeInstance()
        await inst.sendTextMessage('27820000000', 'Reminder', { id: '3EB0ABC123DEF', fromMe: 'true' })
        assert.strictEqual(calls[0][2].quoted.key.fromMe, true)
        assert.deepStrictEqual(calls[0][2].quoted.message, { conversation: '…' })
    })
    it('uses the real message when it is still in memory', async () => {
        const real = { key: { remoteJid: 'x@s.whatsapp.net', id: 'REAL1234', fromMe: false }, message: { imageMessage: { caption: 'slip' } } }
        const { inst, calls } = fakeInstance([real])
        await inst.sendTextMessage('27820000000', 'Got it', { id: 'REAL1234', text: 'ignored' })
        assert.strictEqual(calls[0][2].quoted, real)
    })
    it('ignores a bad id and sends a plain message', async () => {
        const { inst, calls } = fakeInstance()
        await inst.sendTextMessage('27820000000', 'hi', { id: 'bad id;drop' })
        assert.strictEqual(calls[0][2], undefined)
    })
    it('cuts a long quoted text', async () => {
        const { inst, calls } = fakeInstance()
        await inst.sendTextMessage('27820000000', 'hi', { id: 'ABCDEF12', text: 'x'.repeat(900) })
        assert.strictEqual(calls[0][2].quoted.message.conversation.length, 500)
    })
})
