import type {Turn, TurnResult} from './types.ts';

export interface NamedResource {id: string; name: string}
export interface SessionListItem extends NamedResource {createdAt?: number}
export interface SessionRef {id: string; branch: string; title?: string; createdAt?: number}
export interface TaskControl {
    action: 'stop' | 'continue' | 'approve' | 'reject';
    taskId: string;
    epoch: number;
    interactionId?: string;
    revision?: number;
}
export interface TaskView extends NamedResource {
    status: string;
    controls: Array<{label: string; control: TaskControl}>;
}
export interface ChannelApplication {
    sessionLink?(sessionId: string): string | undefined;
    projects(): Promise<NamedResource[]>;
    agents(projectId: string): Promise<NamedResource[]>;
    sessions(projectId: string): Promise<SessionListItem[]>;
    open(projectId: string, sessionId: string, branch?: string): Promise<SessionRef>;
    create(projectId: string, sessionId: string): Promise<SessionRef>;
    submit(turn: Turn, text: string): Promise<boolean>;
    result(turn: Turn): Promise<TurnResult | undefined>;
    tasks(sessionId: string): Promise<NamedResource[]>;
    approvals(sessionId: string): Promise<NamedResource[]>;
    task(sessionId: string, taskId: string): Promise<TaskView>;
    control(sessionId: string, request: TaskControl, operationId: string): Promise<void>;
}
