export interface Address {
    accountId: string;
    conversationId: string;
    senderId: string;
}

export interface InboundMessage extends Address {
    id: string;
    text?: string;
    replyContext?: string;
}

export interface DeliveryReceipt {id: string; providerId?: string}
export interface ChannelHealth {status: 'stopped' | 'polling' | 'degraded' | 'reauthenticate'; code?: string}

export interface ChannelAdapter {
    readonly id: string;
    readonly capabilities: {directMessage: boolean; groupMessage: boolean; text: boolean; push: 'none' | 'context'};
    run(signal: AbortSignal): Promise<void>;
    send(address: Address, text: string, context: string, id: string, signal: AbortSignal): Promise<DeliveryReceipt>;
    health(): ChannelHealth;
}

export interface ChannelIngress {
    cursor(): string;
    checkpoint(cursor: string): void;
    receive(message: InboundMessage, signal: AbortSignal): Promise<void>;
}

export interface Binding {
    ownerId: string;
    address: Address;
    projectId: string;
    agentId: string;
    sessionId?: string;
    branch?: string;
}

export interface Scope {
    ownerId: string;
    target: string;
    projects: string[];
    agents: string[];
    controls: boolean;
}

export interface Turn {
    id: string;
    projectId: string;
    agentId: string;
    sessionId: string;
    branch: string;
}

export interface TurnResult {
    status: string;
    text?: string;
    terminal: boolean;
}
