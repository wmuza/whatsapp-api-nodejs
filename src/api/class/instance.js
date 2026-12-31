/* eslint-disable no-unsafe-optional-chaining */
const QRCode = require('qrcode')
const qrcodeTerminal = require('qrcode-terminal')
const pino = require('pino')
const {
    default: makeWASocket,
    DisconnectReason,
    fetchLatestBaileysVersion,
} = require('baileys')
const { v4: uuidv4 } = require('uuid')
const processButton = require('../helper/processbtn')
const generateVC = require('../helper/genVc')
const Chat = require('../models/chat.model')
const SessionModel = require('../models/session.model')
const axios = require('axios')
const config = require('../../config/config')
const downloadMessage = require('../helper/downloadMsg')
const uploadToGcs = require('../helper/uploadToGcs')
const logger = require('pino')()
const { SAVED_TYPES, plainMessage } = require('../helper/messageContent')
const {
    MessageSecrets,
    isEncryptedEdit,
    keepSecretsFromPhone,
    readEncryptedEdit,
} = require('../helper/encryptedEdit')
const { messageChange } = require('../helper/messageChange')
const { webhookEvent } = require('../helper/inboundProof')
const useMongooseAuthState = require('../helper/mongooseAuthState')
const { CHECK_EVERY_MS, ConnectionWatch } = require('../helper/connectionWatch')
const {
    RETRY_DELAYS_MS,
    SeenIds,
    UnreadableMessages,
    isUnreadable,
    newHealth,
    selectMessages,
    shouldRetry,
} = require('../helper/webhookDelivery')

// When another copy of this app takes the line (during a deploy), taking it
// back at once makes both copies kick each other out every few seconds
const REPLACED_WAIT_MS = 15 * 1000

keepSecretsFromPhone()

class WhatsAppInstance {
    socketConfig = {
        // Without a limit, one question that WhatsApp never answers stops all
        // incoming messages until the line drops
        defaultQueryTimeoutMs: 60000,
        printQRInTerminal: false,
        logger: pino({
            level: config.log.level,
        }),
    }
    key = ''
    authState
    allowWebhook = null
    webhook = null

    instance = {
        key: this.key,
        chats: [],
        qr: '',
        messages: [],
        qrRetry: 0,
        customWebhook: '',
    }

    axiosInstance = axios.create({
        baseURL: config.webhookUrl,
    })

    health = newHealth()
    seenIds = new SeenIds()
    secrets = new MessageSecrets()
    unreadable = new UnreadableMessages()
    watch = new ConnectionWatch()
    watchTimer = null
    retryDelays = RETRY_DELAYS_MS
    replacedWaitMs = REPLACED_WAIT_MS
    deliveries = new Set()
    stopping = false

    constructor(key, allowWebhook, webhook) {
        this.key = key ? key : uuidv4()
        this.instance.customWebhook = this.webhook ? this.webhook : webhook
        this.allowWebhook = config.webhookEnabled
            ? config.webhookEnabled
            : allowWebhook
        if (this.allowWebhook && this.instance.customWebhook !== null) {
            this.allowWebhook = true
            this.instance.customWebhook = webhook
            this.axiosInstance = axios.create({
                baseURL: webhook,
            })
        }
    }

    async SendWebhook(type, body, key) {
        if (!this.allowWebhook) return
        // Not awaited: a slow webhook must not hold up WhatsApp events
        const delivery = this.deliverWebhook(type, body, key)
        this.deliveries.add(delivery)
        delivery.finally(() => this.deliveries.delete(delivery))
    }

    async deliverWebhook(type, body, key) {
        // A retry carries the original timestamp, signed content and proof.
        let event
        for (let attempt = 0; ; attempt++) {
            try {
                event ??= webhookEvent(type, body, key, config.token)
                await this.axiosInstance.post('', event)
                this.health.delivered++
                this.health.last_delivered_at = new Date().toISOString()
                return true
            } catch (error) {
                const reason =
                    error?.response?.status || error?.code || 'unknown'
                const delay = this.retryDelays[attempt]
                if (shouldRetry(error) && delay !== undefined) {
                    this.health.retried++
                    logger.warn(
                        `[${this.key}] Webhook ${type} not delivered (${reason}), next try in ${delay} ms`
                    )
                    await new Promise((resolve) => setTimeout(resolve, delay))
                    continue
                }
                if (type === 'message') {
                    this.health.failed++
                    this.health.last_failed_at = new Date().toISOString()
                    this.health.last_failed_reason = String(reason)
                }
                logger.error(
                    `[${this.key}] Webhook ${type} given up after ${
                        attempt + 1
                    } tries (${reason}), message id ${body?.key?.id || 'none'}`
                )
                return false
            }
        }
    }

    // Goes to Wibi itself: the webhook receiver only knows new messages. Wibi answers
    // 404 while the message is not saved yet, and a file takes a while to save.
    async deliverChange(change) {
        for (let attempt = 0; ; attempt++) {
            try {
                await axios.post(
                    config.messageChangeUrl,
                    { ...change, instanceKey: this.key },
                    {
                        headers: { Authorization: `Bearer ${config.token}` },
                        timeout: 30000,
                    }
                )
                this.health.changes[change.kind]++
                return true
            } catch (error) {
                const status = error?.response?.status
                const delay = this.retryDelays[attempt]
                // Saving the same change twice does no harm, so also after a 5xx
                if ((!status || status === 404 || status >= 500) && delay) {
                    await new Promise((resolve) => setTimeout(resolve, delay))
                    continue
                }
                this.health.changes.failed++
                this.health.changes.last_failed_reason = String(
                    status || error?.code || 'unknown'
                )
                logger.error(
                    `[${this.key}] Message ${
                        change.messageId
                    } was ${change.kind}, but Wibi could not save that (${
                        this.health.changes.last_failed_reason
                    })`
                )
                return false
            }
        }
    }

    SendChange(change) {
        if (!this.allowWebhook || !config.token) return
        if (!config.messageChangeUrl) return
        // Not awaited, like SendWebhook
        const delivery = this.deliverChange(change)
        this.deliveries.add(delivery)
        delivery.finally(() => this.deliveries.delete(delivery))
    }

    // Messages wait inside Baileys while it catches up after connecting. WhatsApp
    // already counts them as received, and Baileys throws them away when the
    // line closes, so they are passed on first.
    passOnWaiting(sock) {
        try {
            sock?.ev.flush?.()
        } catch (error) {
            logger.error(
                `[${this.key}] Could not pass on waiting messages: ${error.message}`
            )
        }
    }

    // For a shutdown: lets go of the line, and finishes what was received
    async stop(maxWaitMs = 10000) {
        this.stopping = true
        clearInterval(this.watchTimer)
        const sock = this.instance.sock
        try {
            this.passOnWaiting(sock)
            await sock?.end(undefined)
        } catch (error) {
            logger.error(`[${this.key}] Could not close: ${error.message}`)
        }
        const until = Date.now() + maxWaitMs
        do {
            await new Promise((resolve) => setTimeout(resolve, 100))
        } while (this.deliveries.size && Date.now() < until)
        return this.deliveries.size === 0
    }

    // Connects again when messages have stopped coming through
    async checkConnection() {
        const sock = this.instance.sock
        const reason = this.watch.check()
        if (!reason) return
        this.health.forced_reconnects++
        this.health.last_forced_at = new Date().toISOString()
        this.health.last_forced_reason = reason
        logger.warn(
            `[${this.key}] Messages are not coming through (${reason}), connecting again`
        )
        // Closing it brings 'connection.update' with 'close', which reconnects
        await sock.end(
            Object.assign(new Error('Messages stopped coming through'), {
                output: { statusCode: DisconnectReason.connectionLost },
            })
        )
    }

    startWatch() {
        if (this.watchTimer) return
        this.watchTimer = setInterval(() => {
            this.checkConnection().catch((error) =>
                logger.error(
                    `[${this.key}] Could not connect again: ${error.message}`
                )
            )
        }, CHECK_EVERY_MS)
        this.watchTimer.unref()
    }

    async init() {
        logger.info(`[${this.key}] Initializing WhatsApp instance...`)

        // Use Mongoose-based auth state (like whatsapp-api-local)
        const { state, saveCreds } = await useMongooseAuthState(this.key)
        this.authState = { state: state, saveCreds: saveCreds }

        // Fetch latest Baileys version for protocol compatibility
        const { version, isLatest } = await fetchLatestBaileysVersion()
        logger.info(`[${this.key}] Using Baileys version: ${version.join('.')}, isLatest: ${isLatest}`)

        // Configure socket with auth state and version
        this.socketConfig.auth = this.authState.state
        this.socketConfig.version = version
        this.socketConfig.browser = Object.values(config.browser)
        this.socketConfig.markOnlineOnConnect = true
        this.socketConfig.generateHighQualityLinkPreview = true
        this.socketConfig.syncFullHistory = false
        this.socketConfig.getMessage = async () => {
            return { conversation: 'Message not available' }
        }

        logger.info(`[${this.key}] Browser config: ${JSON.stringify(this.socketConfig.browser)}`)

        // Create socket with updated config
        this.instance.sock = makeWASocket(this.socketConfig)
        this.setHandler()
        logger.info(`[${this.key}] Socket created and handlers set`)
        return this
    }

    setHandler() {
        const sock = this.instance.sock
        // on credentials update save state
        sock?.ev.on('creds.update', async () => {
            await this.authState.saveCreds()

            // Update Session model to mark that credentials exist
            if (config.mongoose.enabled) {
                await SessionModel.findOneAndUpdate(
                    { sessionId: this.key },
                    {
                        sessionId: this.key,
                        hasCreds: true,
                        updatedAt: new Date()
                    },
                    { upsert: true, new: true }
                )
                logger.info(`[${this.key}] Session metadata saved to MongoDB`)
            }
        })

        // on socket closed, opened, connecting
        sock?.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update

            if (update.receivedPendingNotifications)
                this.watch.waitingMessagesDone(sock)

            if (connection === 'connecting') return

            if (connection === 'close') {
                this.watch.closed()
                this.passOnWaiting(sock)
                const closeCode = lastDisconnect?.error?.output?.statusCode
                this.health.last_close_at = new Date().toISOString()
                this.health.last_close_code = closeCode ?? null
                this.health.reconnects++
                logger.warn(
                    `[${this.key}] Connection closed (${closeCode ?? 'no code'})`
                )
                if (this.stopping) return
                if (closeCode === DisconnectReason.connectionReplaced) {
                    await new Promise((resolve) =>
                        setTimeout(resolve, this.replacedWaitMs)
                    )
                    if (this.stopping) return
                }
                // reconnect if not logged out
                if (
                    lastDisconnect?.error?.output?.statusCode !==
                    DisconnectReason.loggedOut
                ) {
                    await this.init()
                } else {
                    // Delete all auth data for this session from MongoDB
                    const mongoose = require('mongoose')
                    const collectionName = `auth_${this.key}`
                    try {
                        if (mongoose.connection.db) {
                            await mongoose.connection.db.dropCollection(collectionName)
                            logger.info(`[${this.key}] STATE: Dropped collection ${collectionName}`)
                        }
                    } catch (err) {
                        logger.warn(`[${this.key}] Could not drop collection: ${err.message}`)
                    }

                    // Delete session metadata from MongoDB
                    if (config.mongoose.enabled) {
                        await SessionModel.findOneAndDelete({ sessionId: this.key })
                        logger.info(`[${this.key}] Session metadata deleted from MongoDB`)
                    }

                    this.instance.online = false
                }

                if (
                    [
                        'all',
                        'connection',
                        'connection.update',
                        'connection:close',
                    ].some((e) => config.webhookAllowedEvents.includes(e))
                )
                    await this.SendWebhook(
                        'connection',
                        {
                            connection: connection,
                        },
                        this.key
                    )
            } else if (connection === 'open') {
                this.health.last_open_at = new Date().toISOString()
                this.watch.opened(sock)
                this.startWatch()
                if (config.mongoose.enabled) {
                    let alreadyThere = await Chat.findOne({
                        key: this.key,
                    }).exec()
                    if (!alreadyThere) {
                        const saveChat = new Chat({ key: this.key })
                        await saveChat.save()
                    }

                    // Save session metadata with user information
                    const user = sock.user
                    await SessionModel.findOneAndUpdate(
                        { sessionId: this.key },
                        {
                            sessionId: this.key,
                            hasCreds: true,
                            status: 'connected',
                            qrCode: null,
                            user: user ? {
                                id: user.id,
                                name: user.name || user.verifiedName || 'Unknown',
                                phone: user.id?.split('@')[0] || ''
                            } : null,
                            webhookUrl: this.webhookUrl,
                            lastConnected: new Date(),
                            updatedAt: new Date()
                        },
                        { upsert: true, new: true }
                    )
                    logger.info(`[${this.key}] Session connected and metadata saved`)
                }
                this.instance.online = true
                if (
                    [
                        'all',
                        'connection',
                        'connection.update',
                        'connection:open',
                    ].some((e) => config.webhookAllowedEvents.includes(e))
                )
                    await this.SendWebhook(
                        'connection',
                        {
                            connection: connection,
                        },
                        this.key
                    )
            }

            if (qr) {
                // Display QR code in terminal (like whatsapp-api-local)
                // eslint-disable-next-line no-console
                console.log(`\n📱 QR CODE for session: ${this.key} (Attempt ${this.instance.qrRetry + 1}/${config.instance.maxRetryQr})`)
                // eslint-disable-next-line no-console
                console.log('Scan this QR code with WhatsApp:')
                qrcodeTerminal.generate(qr, { small: true })
                // eslint-disable-next-line no-console
                console.log('Waiting for QR scan...\n')

                // Also generate base64 for web display
                QRCode.toDataURL(qr).then((url) => {
                    this.instance.qr = url
                    this.instance.qrRetry++
                    logger.info(`[${this.key}] QR code generated successfully (attempt ${this.instance.qrRetry}/${config.instance.maxRetryQr})`)

                    if (this.instance.qrRetry >= config.instance.maxRetryQr) {
                        // close WebSocket connection
                        this.instance.sock.ws.close()
                        // remove all events
                        this.instance.sock.ev.removeAllListeners()
                        this.instance.qr = ' '
                        logger.info(`[${this.key}] Max QR retries reached - socket connection terminated`)
                    }
                }).catch((err) => {
                    logger.error(`[${this.key}] QR code generation failed:`, err)
                })
            }
        })

        // sending presence
        sock?.ev.on('presence.update', async (json) => {
            if (
                ['all', 'presence', 'presence.update'].some((e) =>
                    config.webhookAllowedEvents.includes(e)
                )
            )
                await this.SendWebhook('presence', json, this.key)
        })

        // on receive all chats
        sock?.ev.on('chats.set', async ({ chats }) => {
            this.instance.chats = []
            const recivedChats = chats.map((chat) => {
                return {
                    ...chat,
                    messages: [],
                }
            })
            this.instance.chats.push(...recivedChats)
            await this.updateDb(this.instance.chats)
            await this.updateDbGroupsParticipants()
        })

        // on recive new chat
        sock?.ev.on('chats.upsert', (newChat) => {
            //console.log('chats.upsert')
            //console.log(newChat)
            const chats = newChat.map((chat) => {
                return {
                    ...chat,
                    messages: [],
                }
            })
            this.instance.chats.push(...chats)
        })

        // on chat change
        sock?.ev.on('chats.update', (changedChat) => {
            //console.log('chats.update')
            //console.log(changedChat)
            changedChat.map((chat) => {
                const index = this.instance.chats.findIndex(
                    (pc) => pc.id === chat.id
                )
                const PrevChat = this.instance.chats[index]
                this.instance.chats[index] = {
                    ...PrevChat,
                    ...chat,
                }
            })
        })

        // on chat delete
        sock?.ev.on('chats.delete', (deletedChats) => {
            //console.log('chats.delete')
            //console.log(deletedChats)
            deletedChats.map((chat) => {
                const index = this.instance.chats.findIndex(
                    (c) => c.id === chat
                )
                this.instance.chats.splice(index, 1)
            })
        })

        // on new mssage
        sock?.ev.on('messages.upsert', async (m) => {
            //console.log('messages.upsert')
            //console.log(m)
            if (m.type === 'prepend')
                this.instance.messages.unshift(...m.messages)
            // Also of what this API sent: a person can edit that on the phone
            this.secrets.remember(m.messages)
            const messages = selectMessages(m.type, m.messages)
            if (!messages.length) return

            // https://adiwajshing.github.io/Baileys/#reading-messages
            if (config.markMessagesRead) {
                const unreadMessages = messages.map((msg) => {
                    return {
                        remoteJid: msg.key.remoteJid,
                        id: msg.key.id,
                        participant: msg.key?.participant,
                    }
                })
                try {
                    await sock.readMessages(unreadMessages)
                } catch (error) {
                    logger.warn(
                        `[${this.key}] Could not mark messages as read: ${error.message}`
                    )
                }
            }

            this.instance.messages.unshift(...messages)

            messages.map(async (msg) => {
                this.health.last_message_at = new Date().toISOString()
                if (isUnreadable(msg)) {
                    // Baileys asks for it again; if that works it comes back here
                    this.unreadable.add(msg.key)
                    this.health.unreadable++
                    this.health.last_unreadable_at = new Date().toISOString()
                    logger.warn(
                        `[${this.key}] Message ${msg.key?.id} could not be read (${
                            msg.messageStubParameters?.[0] || 'no reason given'
                        })`
                    )
                }
                if (!msg.message) return
                this.unreadable.arrived(msg.key)

                const encrypted = isEncryptedEdit(msg)
                const change = messageChange(
                    encrypted
                        ? readEncryptedEdit(
                              msg,
                              this.secrets,
                              sock.user || this.authState?.state?.creds?.me
                          ) || msg
                        : msg
                )
                if (encrypted && !change) {
                    this.health.changes.unreadable++
                    logger.warn(
                        `[${this.key}] Message ${msg.key.id} is an edit that could not be read`
                    )
                    return
                }
                if (change) {
                    if (this.seenIds.firstTime(msg.key)) this.SendChange(change)
                    return
                }

                const { type: messageType, message } = plainMessage(msg.message)
                if (!messageType || messageType === 'protocolMessage') return

                if (!this.seenIds.firstTime(msg.key)) return
                if (m.type === 'append') {
                    this.health.late++
                    logger.info(
                        `[${this.key}] Passing on message ${msg.key.id} that arrived during a reconnect`
                    )
                }

                if (!SAVED_TYPES.includes(messageType)) {
                    const seen = this.health.not_saved
                    seen[messageType] = (seen[messageType] || 0) + 1
                    logger.info(
                        `[${this.key}] Message ${msg.key.id} is a ${messageType}, which the webhook does not save`
                    )
                }

                const webhookData = {
                    key: this.key,
                    ...msg,
                    message,
                }

                if (messageType === 'conversation') {
                    webhookData['text'] = m
                }

                // Always download media for messages that contain media
                // This is required for the backend to process media properly
                const mediaTypes = {
                    'imageMessage': 'image',
                    'videoMessage': 'video',
                    'audioMessage': 'audio',
                    'documentMessage': 'document'
                }

                if (mediaTypes[messageType]) {
                    try {
                        const mediaBuffer = await downloadMessage(
                            message[messageType],
                            mediaTypes[messageType]
                        )

                        // If GCS is enabled, upload to Google Cloud Storage and send URL
                        if (config.gcs.enabled) {
                            try {
                                const mediaUrl = await uploadToGcs(
                                    mediaBuffer,
                                    mediaTypes[messageType],
                                    this.key
                                )
                                // Send public URL instead of buffer
                                webhookData['mediaUrl'] = mediaUrl
                                logger.info(`[${this.key}] Media uploaded to GCS: ${mediaUrl}`)
                            } catch (gcsError) {
                                logger.error(`[${this.key}] Failed to upload to GCS: ${gcsError.message}`)
                                // Fallback to sending buffer if GCS upload fails
                                webhookData['mediaBuffer'] = mediaBuffer
                            }
                        } else {
                            // Send media buffer for backend processing (backward compatibility)
                            webhookData['mediaBuffer'] = mediaBuffer
                        }

                        // Also keep msgContent for backward compatibility if webhookBase64 is enabled
                        if (config.webhookBase64 && !config.gcs.enabled) {
                            webhookData['msgContent'] = mediaBuffer
                        }
                    } catch (error) {
                        logger.error(`[${this.key}] Failed to download ${messageType}: ${error.message}`)
                        // Continue with webhook even if download fails
                    }
                }

                if (
                    ['all', 'messages', 'messages.upsert'].some((e) =>
                        config.webhookAllowedEvents.includes(e)
                    )
                )
                    await this.SendWebhook('message', webhookData, this.key)
            })
        })

        sock?.ev.on('messages.update', async () => {
            //console.log('messages.update')
            //console.dir(messages);
        })
        sock?.ws.on('CB:call', async (data) => {
            if (data.content) {
                if (data.content.find((e) => e.tag === 'offer')) {
                    const content = data.content.find((e) => e.tag === 'offer')
                    if (
                        ['all', 'call', 'CB:call', 'call:offer'].some((e) =>
                            config.webhookAllowedEvents.includes(e)
                        )
                    )
                        await this.SendWebhook(
                            'call_offer',
                            {
                                id: content.attrs['call-id'],
                                timestamp: parseInt(data.attrs.t),
                                user: {
                                    id: data.attrs.from,
                                    platform: data.attrs.platform,
                                    platform_version: data.attrs.version,
                                },
                            },
                            this.key
                        )
                } else if (data.content.find((e) => e.tag === 'terminate')) {
                    const content = data.content.find(
                        (e) => e.tag === 'terminate'
                    )

                    if (
                        ['all', 'call', 'call:terminate'].some((e) =>
                            config.webhookAllowedEvents.includes(e)
                        )
                    )
                        await this.SendWebhook(
                            'call_terminate',
                            {
                                id: content.attrs['call-id'],
                                user: {
                                    id: data.attrs.from,
                                },
                                timestamp: parseInt(data.attrs.t),
                                reason: data.content[0].attrs.reason,
                            },
                            this.key
                        )
                }
            }
        })

        sock?.ev.on('groups.upsert', async (newChat) => {
            //console.log('groups.upsert')
            //console.log(newChat)
            this.createGroupByApp(newChat)
            if (
                ['all', 'groups', 'groups.upsert'].some((e) =>
                    config.webhookAllowedEvents.includes(e)
                )
            )
                await this.SendWebhook(
                    'group_created',
                    {
                        data: newChat,
                    },
                    this.key
                )
        })

        sock?.ev.on('groups.update', async (newChat) => {
            //console.log('groups.update')
            //console.log(newChat)
            this.updateGroupSubjectByApp(newChat)
            if (
                ['all', 'groups', 'groups.update'].some((e) =>
                    config.webhookAllowedEvents.includes(e)
                )
            )
                await this.SendWebhook(
                    'group_updated',
                    {
                        data: newChat,
                    },
                    this.key
                )
        })

        sock?.ev.on('group-participants.update', async (newChat) => {
            //console.log('group-participants.update')
            //console.log(newChat)
            this.updateGroupParticipantsByApp(newChat)
            if (
                [
                    'all',
                    'groups',
                    'group_participants',
                    'group-participants.update',
                ].some((e) => config.webhookAllowedEvents.includes(e))
            )
                await this.SendWebhook(
                    'group_participants_updated',
                    {
                        data: newChat,
                    },
                    this.key
                )
        })
    }

    async deleteInstance(key) {
        try {
            await Chat.findOneAndDelete({ key: key })
        } catch (e) {
            logger.error('Error updating document failed')
        }
    }

    async getInstanceDetail(key) {
        return {
            instance_key: key,
            phone_connected: this.instance?.online,
            webhookUrl: this.instance.customWebhook,
            health: {
                ...this.health,
                unreadable_waiting: this.unreadable.times(),
            },
            user: this.instance?.online ? this.instance.sock?.user : {},
        }
    }

    getWhatsAppId(id) {
        // Pass through fully-qualified JIDs untouched: users (@s.whatsapp.net),
        // groups (@g.us), channels/newsletters (@newsletter) and broadcast lists
        // (@broadcast). Only bare numbers get a server suffix appended.
        if (
            id.includes('@g.us') ||
            id.includes('@s.whatsapp.net') ||
            id.includes('@newsletter') ||
            id.includes('@broadcast')
        )
            return id
        return id.includes('-') ? `${id}@g.us` : `${id}@s.whatsapp.net`
    }

    async verifyId(id) {
        // Groups, channels and broadcast targets aren't WhatsApp accounts, so
        // skip the onWhatsApp() existence check for them.
        if (
            id.includes('@g.us') ||
            id.includes('@newsletter') ||
            id.includes('@broadcast')
        )
            return true
        const [result] = await this.instance.sock?.onWhatsApp(id)
        if (result?.exists) return true
        throw new Error('no account exists')
    }

    async sendTextMessage(to, message, quote) {
        const jid = this.getWhatsAppId(to)
        await this.verifyId(jid)
        const quoted = this.buildQuoted(jid, quote)
        const data = await this.instance.sock?.sendMessage(
            jid,
            { text: message },
            quoted ? { quoted } : undefined
        )
        return data
    }

    // Optional reply-to: quote = { id, text, fromMe, participant }.
    // Uses the real message when it is still in memory, otherwise builds a
    // minimal one (key + text) which is all WhatsApp needs to show the quote.
    // Returns null when no usable id is given, so callers fall back to a
    // plain message instead of failing.
    buildQuoted(jid, quote) {
        if (!quote || typeof quote.id !== 'string') return null
        const id = quote.id.trim()
        if (!/^[A-Za-z0-9_-]{6,80}$/.test(id)) return null
        const known = (this.instance.messages || []).find(
            (m) => m?.key?.id === id && m?.message
        )
        if (known) return known
        const fromMe = quote.fromMe === true || quote.fromMe === 'true'
        const key = { remoteJid: jid, id, fromMe }
        if (typeof quote.participant === 'string' && quote.participant)
            key.participant = quote.participant
        const text =
            typeof quote.text === 'string' && quote.text.trim()
                ? quote.text.slice(0, 500)
                : '…'
        return { key, message: { conversation: text } }
    }

    async sendMediaFile(to, file, type, caption = '', filename) {
        await this.verifyId(this.getWhatsAppId(to))
        const data = await this.instance.sock?.sendMessage(
            this.getWhatsAppId(to),
            {
                mimetype: file.mimetype,
                [type]: file.buffer,
                caption: caption,
                ptt: type === 'audio' ? true : false,
                fileName: filename ? filename : file.originalname,
            }
        )
        return data
    }

    async sendUrlMediaFile(to, url, type, mimeType, caption = '') {
        await this.verifyId(this.getWhatsAppId(to))

        const data = await this.instance.sock?.sendMessage(
            this.getWhatsAppId(to),
            {
                [type]: {
                    url: url,
                },
                caption: caption,
                mimetype: mimeType,
            }
        )
        return data
    }

    async DownloadProfile(of) {
        await this.verifyId(this.getWhatsAppId(of))
        const ppUrl = await this.instance.sock?.profilePictureUrl(
            this.getWhatsAppId(of),
            'image'
        )
        return ppUrl
    }

    async getUserStatus(of) {
        await this.verifyId(this.getWhatsAppId(of))
        const status = await this.instance.sock?.fetchStatus(
            this.getWhatsAppId(of)
        )
        return status
    }

    async blockUnblock(to, data) {
        await this.verifyId(this.getWhatsAppId(to))
        const status = await this.instance.sock?.updateBlockStatus(
            this.getWhatsAppId(to),
            data
        )
        return status
    }

    async sendButtonMessage(to, data) {
        await this.verifyId(this.getWhatsAppId(to))
        const result = await this.instance.sock?.sendMessage(
            this.getWhatsAppId(to),
            {
                templateButtons: processButton(data.buttons),
                text: data.text ?? '',
                footer: data.footerText ?? '',
                viewOnce: true,
            }
        )
        return result
    }

    async sendContactMessage(to, data) {
        await this.verifyId(this.getWhatsAppId(to))
        const vcard = generateVC(data)
        const result = await this.instance.sock?.sendMessage(
            await this.getWhatsAppId(to),
            {
                contacts: {
                    displayName: data.fullName,
                    contacts: [{ displayName: data.fullName, vcard }],
                },
            }
        )
        return result
    }

    async sendListMessage(to, data) {
        await this.verifyId(this.getWhatsAppId(to))
        const result = await this.instance.sock?.sendMessage(
            this.getWhatsAppId(to),
            {
                text: data.text,
                sections: data.sections,
                buttonText: data.buttonText,
                footer: data.description,
                title: data.title,
                viewOnce: true,
            }
        )
        return result
    }

    async sendMediaButtonMessage(to, data) {
        await this.verifyId(this.getWhatsAppId(to))

        const result = await this.instance.sock?.sendMessage(
            this.getWhatsAppId(to),
            {
                [data.mediaType]: {
                    url: data.image,
                },
                footer: data.footerText ?? '',
                caption: data.text,
                templateButtons: processButton(data.buttons),
                mimetype: data.mimeType,
                viewOnce: true,
            }
        )
        return result
    }

    async setStatus(status, to) {
        await this.verifyId(this.getWhatsAppId(to))

        const result = await this.instance.sock?.sendPresenceUpdate(status, to)
        return result
    }

    // change your display picture or a group's
    async updateProfilePicture(id, url) {
        try {
            const img = await axios.get(url, { responseType: 'arraybuffer' })
            const res = await this.instance.sock?.updateProfilePicture(
                id,
                img.data
            )
            return res
        } catch (e) {
            //console.log(e)
            return {
                error: true,
                message: 'Unable to update profile picture',
            }
        }
    }

    // get user or group object from db by id
    async getUserOrGroupById(id) {
        try {
            let Chats = await this.getChat()
            const group = Chats.find((c) => c.id === this.getWhatsAppId(id))
            if (!group)
                throw new Error(
                    'unable to get group, check if the group exists'
                )
            return group
        } catch (e) {
            logger.error(e)
            logger.error('Error get group failed')
        }
    }

    // Group Methods
    parseParticipants(users) {
        return users.map((users) => this.getWhatsAppId(users))
    }

    async updateDbGroupsParticipants() {
        try {
            let groups = await this.groupFetchAllParticipating()
            let Chats = await this.getChat()
            if (groups && Chats) {
                for (const value of Object.values(groups)) {
                    let group = Chats.find((c) => c.id === value.id)
                    if (group) {
                        let participants = []
                        for (const participant of Object.values(value.participants)) {
                            participants.push(participant)
                        }
                        group.participant = participants
                        if (value.creation) {
                            group.creation = value.creation
                        }
                        if (value.subjectOwner) {
                            group.subjectOwner = value.subjectOwner
                        }
                        Chats.filter((c) => c.id === value.id)[0] = group
                    }
                }
                await this.updateDb(Chats)
            }
        } catch (e) {
            logger.error(e)
            logger.error('Error updating groups failed')
        }
    }

    async createNewGroup(name, users) {
        try {
            const group = await this.instance.sock?.groupCreate(
                name,
                users.map(this.getWhatsAppId)
            )
            return group
        } catch (e) {
            logger.error(e)
            logger.error('Error create new group failed')
        }
    }

    async addNewParticipant(id, users) {
        try {
            const res = await this.instance.sock?.groupAdd(
                this.getWhatsAppId(id),
                this.parseParticipants(users)
            )
            return res
        } catch {
            return {
                error: true,
                message:
                    'Unable to add participant, you must be an admin in this group',
            }
        }
    }

    async makeAdmin(id, users) {
        try {
            const res = await this.instance.sock?.groupMakeAdmin(
                this.getWhatsAppId(id),
                this.parseParticipants(users)
            )
            return res
        } catch {
            return {
                error: true,
                message:
                    'unable to promote some participants, check if you are admin in group or participants exists',
            }
        }
    }

    async demoteAdmin(id, users) {
        try {
            const res = await this.instance.sock?.groupDemoteAdmin(
                this.getWhatsAppId(id),
                this.parseParticipants(users)
            )
            return res
        } catch {
            return {
                error: true,
                message:
                    'unable to demote some participants, check if you are admin in group or participants exists',
            }
        }
    }

    async getAllGroups() {
        let Chats = await this.getChat()
        return Chats.filter((c) => c.id.includes('@g.us')).map((data, i) => {
            return {
                index: i,
                name: data.name,
                jid: data.id,
                participant: data.participant,
                creation: data.creation,
                subjectOwner: data.subjectOwner,
            }
        })
    }

    async leaveGroup(id) {
        try {
            let Chats = await this.getChat()
            const group = Chats.find((c) => c.id === id)
            if (!group) throw new Error('no group exists')
            return await this.instance.sock?.groupLeave(id)
        } catch (e) {
            logger.error(e)
            logger.error('Error leave group failed')
        }
    }

    async getInviteCodeGroup(id) {
        try {
            let Chats = await this.getChat()
            const group = Chats.find((c) => c.id === id)
            if (!group)
                throw new Error(
                    'unable to get invite code, check if the group exists'
                )
            return await this.instance.sock?.groupInviteCode(id)
        } catch (e) {
            logger.error(e)
            logger.error('Error get invite group failed')
        }
    }

    async getInstanceInviteCodeGroup(id) {
        try {
            return await this.instance.sock?.groupInviteCode(id)
        } catch (e) {
            logger.error(e)
            logger.error('Error get invite group failed')
        }
    }

    // get Chat object from db
    async getChat(key = this.key) {
        let dbResult = await Chat.findOne({ key: key }).exec()
        let ChatObj = dbResult.chat
        return ChatObj
    }

    // create new group by application
    async createGroupByApp(newChat) {
        try {
            let Chats = await this.getChat()
            let group = {
                id: newChat[0].id,
                name: newChat[0].subject,
                participant: newChat[0].participants,
                messages: [],
                creation: newChat[0].creation,
                subjectOwner: newChat[0].subjectOwner,
            }
            Chats.push(group)
            await this.updateDb(Chats)
        } catch (e) {
            logger.error(e)
            logger.error('Error updating document failed')
        }
    }

    async updateGroupSubjectByApp(newChat) {
        //console.log(newChat)
        try {
            if (newChat[0] && newChat[0].subject) {
                let Chats = await this.getChat()
                Chats.find((c) => c.id === newChat[0].id).name =
                    newChat[0].subject
                await this.updateDb(Chats)
            }
        } catch (e) {
            logger.error(e)
            logger.error('Error updating document failed')
        }
    }

    async updateGroupParticipantsByApp(newChat) {
        //console.log(newChat)
        try {
            if (newChat && newChat.id) {
                let Chats = await this.getChat()
                let chat = Chats.find((c) => c.id === newChat.id)
                let is_owner = false
                if (chat) {
                    if (!chat.participant) {
                        chat.participant = []
                    }
                    if (chat.participant && newChat.action == 'add') {
                        for (const participant of newChat.participants) {
                            chat.participant.push({
                                id: participant,
                                admin: null,
                            })
                        }
                    }
                    if (chat.participant && newChat.action == 'remove') {
                        for (const participant of newChat.participants) {
                            // remove group if they are owner
                            if (chat.subjectOwner == participant) {
                                is_owner = true
                            }
                            chat.participant = chat.participant.filter(
                                (p) => p.id != participant
                            )
                        }
                    }
                    if (chat.participant && newChat.action == 'demote') {
                        for (const participant of newChat.participants) {
                            if (
                                chat.participant.filter(
                                    (p) => p.id == participant
                                )[0]
                            ) {
                                chat.participant.filter(
                                    (p) => p.id == participant
                                )[0].admin = null
                            }
                        }
                    }
                    if (chat.participant && newChat.action == 'promote') {
                        for (const participant of newChat.participants) {
                            if (
                                chat.participant.filter(
                                    (p) => p.id == participant
                                )[0]
                            ) {
                                chat.participant.filter(
                                    (p) => p.id == participant
                                )[0].admin = 'superadmin'
                            }
                        }
                    }
                    if (is_owner) {
                        Chats = Chats.filter((c) => c.id !== newChat.id)
                    } else {
                        Chats.filter((c) => c.id === newChat.id)[0] = chat
                    }
                    await this.updateDb(Chats)
                }
            }
        } catch (e) {
            logger.error(e)
            logger.error('Error updating document failed')
        }
    }

    async groupFetchAllParticipating() {
        try {
            const result =
                await this.instance.sock?.groupFetchAllParticipating()
            return result
        } catch (e) {
            logger.error('Error group fetch all participating failed')
        }
    }

    // update promote demote remove
    async groupParticipantsUpdate(id, users, action) {
        try {
            const res = await this.instance.sock?.groupParticipantsUpdate(
                this.getWhatsAppId(id),
                this.parseParticipants(users),
                action
            )
            return res
        } catch (e) {
            //console.log(e)
            return {
                error: true,
                message:
                    'unable to ' +
                    action +
                    ' some participants, check if you are admin in group or participants exists',
            }
        }
    }

    // update group settings like
    // only allow admins to send messages
    async groupSettingUpdate(id, action) {
        try {
            const res = await this.instance.sock?.groupSettingUpdate(
                this.getWhatsAppId(id),
                action
            )
            return res
        } catch (e) {
            //console.log(e)
            return {
                error: true,
                message:
                    'unable to ' + action + ' check if you are admin in group',
            }
        }
    }

    async groupUpdateSubject(id, subject) {
        try {
            const res = await this.instance.sock?.groupUpdateSubject(
                this.getWhatsAppId(id),
                subject
            )
            return res
        } catch (e) {
            //console.log(e)
            return {
                error: true,
                message:
                    'unable to update subject check if you are admin in group',
            }
        }
    }

    async groupUpdateDescription(id, description) {
        try {
            const res = await this.instance.sock?.groupUpdateDescription(
                this.getWhatsAppId(id),
                description
            )
            return res
        } catch (e) {
            //console.log(e)
            return {
                error: true,
                message:
                    'unable to update description check if you are admin in group',
            }
        }
    }

    // update db document -> chat
    async updateDb(object) {
        try {
            await Chat.updateOne({ key: this.key }, { chat: object })
        } catch (e) {
            logger.error('Error updating document failed')
        }
    }

    async readMessage(msgObj) {
        try {
            const key = {
                remoteJid: msgObj.remoteJid,
                id: msgObj.id,
                participant: msgObj?.participant, // required when reading a msg from group
            }
            const res = await this.instance.sock?.readMessages([key])
            return res
        } catch (e) {
            logger.error('Error read message failed')
        }
    }

    async reactMessage(id, key, emoji) {
        try {
            const reactionMessage = {
                react: {
                    text: emoji, // use an empty string to remove the reaction
                    key: key,
                },
            }
            const res = await this.instance.sock?.sendMessage(
                this.getWhatsAppId(id),
                reactionMessage
            )
            return res
        } catch (e) {
            logger.error('Error react message failed')
        }
    }
}

exports.WhatsAppInstance = WhatsAppInstance
