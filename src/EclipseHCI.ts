
import * as net from 'net';
import { EventEmitter } from 'events';
import HCIRequest from './HCIRequest';
import ProcessResponse from './Responses/ProcessResponse';


export class EclipseHCI extends EventEmitter {
    private address: string;
    private connected: boolean;
    private socket: net.Socket | null;
    private port: number | null;
    private buffer: Buffer; // Add buffer for incomplete packets
    private messageQueue: HCIRequest[];
    private queueProcessor: NodeJS.Timeout | null;
    private rateLimitMs: number;
    private isProcessingQueue: boolean;
    public showDebug: boolean = false; // Add debug flag
    private processResponse: ProcessResponse;
    private connectTimeoutMs: number;

    /** HCI 2.0 TCP port range on the Eclipse CPU card; tried from highest to lowest. */
    public static readonly FIRST_PORT = 52020;
    public static readonly LAST_PORT = 52001;

    /**
     * Resolves with the TCP port once a connection is made, or rejects with an
     * EclipseConnectError when no port in 52020-52001 accepts a connection.
     * Await this before relying on the connection:
     *
     *     const hci = new EclipseHCI('172.16.42.131');
     *     try { const port = await hci.ready; } catch (e) { ... e.attempts ... }
     *
     * The same outcome is also emitted as 'connected' (port) or 'connectFailed' (error).
     */
    public readonly ready: Promise<number>;

    constructor(address: string, rateLimitMs: number = 100, connectTimeoutMs: number = 3000) {
        super(); // Call EventEmitter constructor
        this.address = address;
        this.connected = false;
        this.socket = null;
        this.port = null;
        this.buffer = Buffer.alloc(0); // Initialize empty buffer
        this.messageQueue = [];
        this.queueProcessor = null;
        this.rateLimitMs = rateLimitMs;
        this.isProcessingQueue = false;
        this.connectTimeoutMs = connectTimeoutMs;
        this.processResponse = new ProcessResponse(this); // Initialize ProcessResponse with reference to this

        // Attempt to connect automatically on instantiation.
        this.ready = this.connect();
        // Mark the rejection as handled so a failed connect can't crash the host process
        // (Node treats an unhandled rejection as fatal); callers still see it via `await ready`.
        this.ready.catch(() => { /* reported via 'connectFailed' and `ready` */ });
    }

    // Debug method that only outputs when showDebug is true
    private writeDebug(message: string, ...args: any[]): void {
        if (this.showDebug) {
            console.log(message, ...args);
        }
    }

    /**
     * Try each HCI port in turn (52020 down to 52001) until one accepts a TCP connection.
     * Resolves with the port used. If every port fails, rejects with an EclipseConnectError
     * that lists the reason for each port, and emits 'connectFailed'.
     */
    private async connect(): Promise<number> {
        const attempts: { port: number; error: string }[] = [];

        for (let port = EclipseHCI.FIRST_PORT; port >= EclipseHCI.LAST_PORT; port--) {
            try {
                this.writeDebug(`EHX---Connecting to ${this.address}:${port}`);
                await this.tryConnect(port);
                this.port = port;
                this.writeDebug(`EHX---Connected to ${this.address}:${port}`);
                this.emit('connected', port);
                return port;
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                attempts.push({ port, error: reason });
                this.writeDebug(`EHX---Port ${port} failed: ${reason}`);
            }
        }

        const failure = new EclipseConnectError(this.address, attempts);
        console.error(failure.message);
        this.emit('connectFailed', failure);
        throw failure;
    }

    private tryConnect(port: number): Promise<void> {
        return new Promise((resolve, reject) => {
            const socket = new net.Socket();
            let settled = false;

            const fail = (error: Error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                socket.destroy();
                reject(error);
            };

            const timeout = setTimeout(
                () => fail(new Error(`timeout after ${this.connectTimeoutMs} ms`)),
                this.connectTimeoutMs
            );

            // Only for the connect phase; removed once connected so the live
            // socket's errors are handled by setupSocketHandlers().
            const onConnectError = (error: Error) => fail(error);
            socket.once('error', onConnectError);

            socket.connect(port, this.address, () => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                socket.removeListener('error', onConnectError);
                this.socket = socket;
                this.setupSocketHandlers();
                resolve();
            });
        });
    }

    private setupSocketHandlers(): void {
        if (!this.socket) return;

        this.socket.on('data', (data) => {
            // Change state to connected when receiving messages
            if (!this.connected) {
                this.connected = true;
                this.writeDebug(`EHX---Now receiving messages from ${this.address}:${this.port}`);
                // Start queue processing when connected
                this.startQueueProcessor();
            }
            this.handleMessage(data);
        });

        this.socket.on('close', () => {
            this.connected = false;
            this.socket = null;
            this.stopQueueProcessor();
            this.writeDebug(`Connection closed to ${this.address}:${this.port}`);
        });

        this.socket.on('error', (error) => {
            console.error(`Socket error: ${error.message}`);
            this.connected = false;
            this.socket = null;
            this.stopQueueProcessor();
        });
    }

    private handleMessage(data: Buffer): void {
        // Append new data to existing buffer
        this.buffer = Buffer.concat([this.buffer, data]);

        const startBytes = Buffer.from([0x5A, 0x0F]);
        const endBytes = Buffer.from([0x2E, 0x8D]);

        this.writeDebug(`Buffer now contains ${this.buffer.length} bytes: ${this.buffer.toString('hex')}`);

        // Process all complete messages in the buffer
        while (this.buffer.length > 0) {
            // Find start of message
            const startIndex = this.buffer.indexOf(startBytes);
            if (startIndex === -1) {
                // No start found, keep buffer in case next data completes a start sequence
                this.writeDebug('No start bytes found, keeping buffer for next data');
                break;
            }

            // If start is not at beginning, remove everything before it
            if (startIndex > 0) {
                this.writeDebug(`Discarding ${startIndex} bytes before start sequence`);
                this.buffer = this.buffer.subarray(startIndex);
            }

            // Check if we have enough bytes for start + length field (2 bytes + 2 bytes = 4 bytes minimum)
            if (this.buffer.length < startBytes.length + 2) {
                this.writeDebug('Not enough bytes for length field, waiting for more data');
                break;
            }

            // Read length field (16 bits, big endian) immediately after start bytes
            const lengthField = this.buffer.readUInt16BE(startBytes.length);
            this.writeDebug(`Length field indicates message should be ${lengthField} bytes`);

            // Check if we have the complete message based on length field
            if (this.buffer.length < lengthField) {
                this.writeDebug(`Buffer has ${this.buffer.length} bytes but need ${lengthField}, waiting for more data`);
                break;
            }

            // Extract message based on length field
            const completeMessage = this.buffer.subarray(0, lengthField);

            // Verify end bytes are at expected position
            const expectedEndStart = lengthField - endBytes.length;
            const actualEndBytes = completeMessage.subarray(expectedEndStart);

            if (!actualEndBytes.equals(endBytes)) {
                console.error(`Message length validation failed. Expected end bytes ${endBytes.toString('hex')} at position ${expectedEndStart}, but found ${actualEndBytes.toString('hex')}`);
                // Skip this message and try to find the next valid start
                this.buffer = this.buffer.subarray(startBytes.length);
                continue;
            }

            // Process the validated complete message
            this.processMessage(completeMessage);

            // Remove processed message from buffer
            this.buffer = this.buffer.subarray(lengthField);
            this.writeDebug(`Remaining buffer: ${this.buffer.length} bytes`);
        }
    }



    // Queue management methods
    public addToQueue(request: HCIRequest): void {
        if (request.Urgent) {
            // Find the position to insert urgent message (after other urgent messages)
            let insertIndex = 0;
            for (let i = 0; i < this.messageQueue.length; i++) {
                if (this.messageQueue[i].Urgent) {
                    insertIndex = i + 1;
                } else {
                    break;
                }
            }
            this.messageQueue.splice(insertIndex, 0, request);
            this.writeDebug(`Added urgent message (RequestID: ${request.RequestID}) to queue at position ${insertIndex}`);
        } else {
            this.messageQueue.push(request);
            this.writeDebug(`Added normal message (RequestID: ${request.RequestID}) to queue`);
        }

        this.writeDebug(`Queue size: ${this.messageQueue.length}`);
    }

    public createAndQueueMessage(requestID: number, data: Buffer, urgent: boolean = false, responseID?: number): void {
        const request = new HCIRequest(requestID, data, urgent, responseID);
        this.addToQueue(request);
    }

    private startQueueProcessor(): void {
        if (this.queueProcessor) {
            clearInterval(this.queueProcessor);
        }

        this.queueProcessor = setInterval(() => {
            this.processQueue();
        }, this.rateLimitMs);

        this.writeDebug(`Queue processor started with ${this.rateLimitMs}ms rate limit`);
    }

    private stopQueueProcessor(): void {
        if (this.queueProcessor) {
            clearInterval(this.queueProcessor);
            this.queueProcessor = null;
            this.writeDebug('Queue processor stopped');
        }
    }

    private async processQueue(): Promise<void> {
        if (this.isProcessingQueue || !this.connected || this.messageQueue.length === 0) {
            return;
        }

        this.isProcessingQueue = true;

        try {
            const request = this.messageQueue.shift();
            if (request) {
                await this.sendHCIRequest(request);
            }
        } catch (error) {
            console.error('Error processing queue:', error);
        } finally {
            this.isProcessingQueue = false;
        }
    }

    private async sendHCIRequest(request: HCIRequest): Promise<void> {
        if (!this.socket || !this.connected) {
            console.error('Cannot send message: not connected');
            return;
        }

        try {
            this.writeDebug(`Sending ${request.Urgent ? 'urgent' : 'normal'} message (RequestID: ${request.RequestID}, ${request.Data.length} bytes)`);
            this.writeDebug(`Message data: ${request.toHexString()}`);

            // Change this line to send the complete HCI message
            this.socket.write(request.getRequest());

        } catch (error) {
            console.error(`Failed to send message: ${error}`);
        }
    }

    private processMessage(message: Buffer): void {
        // Delegate to ProcessResponse class
        this.writeDebug(
            "← HCI Reply:",
            message.toString('hex').match(/.{2}/g)?.join(' ') ?? message.toString('hex')
        );
        this.processResponse.processMessage(message);
    }

    // Public method to get queue status
    public getQueueStatus(): { total: number; urgent: number; normal: number } {
        const urgent = this.messageQueue.filter(req => req.Urgent).length;
        const total = this.messageQueue.length;
        return {
            total,
            urgent,
            normal: total - urgent
        };
    }

    // Public method to clear the queue
    public clearQueue(): void {
        const clearedCount = this.messageQueue.length;
        this.messageQueue = [];
        this.writeDebug(`Cleared ${clearedCount} messages from queue`);
    }

    sendMessage(message: string, urgent: boolean = false): boolean {
        if (this.connected) {
            const data = Buffer.from(message);
            this.createAndQueueMessage(0x0001, data, urgent);
            return true;
        }
        return false;
    }

    disconnect(): void {
        this.stopQueueProcessor();
        if (this.socket) {
            this.socket.destroy();
            this.socket = null;
        }
        this.connected = false;
        this.writeDebug(`Disconnected from ${this.address}:${this.port}`);
    }

    getStatus(): string {
        return this.connected ? 'Connected' : 'Disconnected';
    }

    getConnectedPort(): number | null {
        return this.port;
    }
}

/**
 * Thrown (via EclipseHCI.ready) when no HCI port on the matrix accepts a connection.
 * `attempts` holds the reason for every port tried, e.g. ECONNREFUSED or a timeout.
 */
export class EclipseConnectError extends Error {
    public readonly address: string;
    public readonly attempts: { port: number; error: string }[];

    constructor(address: string, attempts: { port: number; error: string }[]) {
        const summary = attempts.map(a => `${a.port}: ${a.error}`).join('; ');
        super(`Unable to connect to Eclipse HCI at ${address} on any port ` +
              `${EclipseHCI.FIRST_PORT}-${EclipseHCI.LAST_PORT}. ${summary}`);
        this.name = 'EclipseConnectError';
        this.address = address;
        this.attempts = attempts;
    }
}

export default EclipseHCI;