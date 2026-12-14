/**
 * Timer boundary events on user tasks, driven through the pure transition
 * function (no MongoDB): armed when the work item opens, canceled when it
 * completes first, and on firing either canceling the task (interrupting) or
 * running the boundary path beside it (non-interrupting).
 */
import { v4 as uuidv4 } from 'uuid';
import { applyTransition } from './transition';
import { parseBpmnXml } from '../model/parser';
import { validateBpmnXml } from '../model/validator';
import type { ContinuationDoc, ProcessInstanceStateDoc, ProcessInstanceEventDoc } from '../db/collections';
import type { NormalizedGraph } from '../model/types';

const bpmn = (cancelActivity: boolean, duration = 'P3D') => `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL">
  <bpmn:process id="Process_1" isExecutable="true">
    <bpmn:startEvent id="Start_1"/>
    <bpmn:userTask id="Task_Review" name="Prüfen"/>
    <bpmn:boundaryEvent id="Timer_Remind" attachedToRef="Task_Review" cancelActivity="${cancelActivity}">
      <bpmn:timerEventDefinition>
        <bpmn:timeDuration xsi:type="bpmn:tFormalExpression">${duration}</bpmn:timeDuration>
      </bpmn:timerEventDefinition>
    </bpmn:boundaryEvent>
    <bpmn:serviceTask id="Task_Remind" name="Erinnern"/>
    <bpmn:endEvent id="End_Normal"/>
    <bpmn:endEvent id="End_Remind"/>
    <bpmn:sequenceFlow id="F1" sourceRef="Start_1" targetRef="Task_Review"/>
    <bpmn:sequenceFlow id="F2" sourceRef="Task_Review" targetRef="End_Normal"/>
    <bpmn:sequenceFlow id="F3" sourceRef="Timer_Remind" targetRef="Task_Remind"/>
    <bpmn:sequenceFlow id="F4" sourceRef="Task_Remind" targetRef="End_Remind"/>
  </bpmn:process>
</bpmn:definitions>`;

const DAY = 24 * 60 * 60 * 1000;
const T0 = new Date('2026-12-14T08:00:00.000Z');

/** Minimal in-memory driver: applies transitions and keeps the continuation queue. */
class Harness {
  state: ProcessInstanceStateDoc;
  queue: ContinuationDoc[] = [];
  events: ProcessInstanceEventDoc[] = [];

  constructor(private graph: NormalizedGraph) {
    this.state = {
      _id: 'inst-1',
      version: 0,
      status: 'RUNNING',
      tokens: [],
      scopes: [],
      waits: { workItems: [], messageSubs: [], timers: [], decisions: [] },
      dedupe: { processedCommandIds: [], completedWorkItemIds: [], processedMessageIds: [], recordedDecisionIds: [] },
      lastEventSeq: 0,
      updatedAt: T0,
    };
    this.queue.push(this.cont('START', {}, T0));
  }

  private cont(kind: ContinuationDoc['kind'], payload: Record<string, unknown>, dueAt: Date): ContinuationDoc {
    return { _id: uuidv4(), instanceId: 'inst-1', dueAt, kind, payload, status: 'READY', attempts: 0, createdAt: T0, updatedAt: T0 };
  }

  /** Process every continuation due at `now`. */
  run(now: Date) {
    for (;;) {
      const idx = this.queue.findIndex((c) => c.dueAt.getTime() <= now.getTime());
      if (idx < 0) return;
      const [c] = this.queue.splice(idx, 1);
      const r = applyTransition(this.state, c!, this.graph, now);
      this.state = { ...this.state, ...r.statePatch };
      this.events.push(...r.events);
      for (const n of r.newContinuations) this.queue.push({ _id: uuidv4(), ...n } as ContinuationDoc);
    }
  }

  completeWork(workItemId: string, now: Date) {
    this.queue.push(this.cont('WORK_COMPLETED', { workItemId }, now));
    this.run(now);
  }

  openWorkItems(nodeId: string) {
    return this.state.waits.workItems.filter((w) => w.nodeId === nodeId && w.status === 'OPEN');
  }

  types() {
    return this.events.map((e) => e.type);
  }
}

async function start(cancelActivity: boolean) {
  const h = new Harness(await parseBpmnXml(bpmn(cancelActivity)));
  h.run(T0);
  return h;
}

describe('boundary timer on a user task', () => {
  it('is armed when the work item opens, due after the ISO duration', async () => {
    const h = await start(true);
    const [review] = h.openWorkItems('Task_Review');
    expect(review).toBeDefined();
    expect(h.state.waits.timers).toHaveLength(1);
    const timer = h.state.waits.timers[0]!;
    expect(timer).toMatchObject({
      nodeId: 'Timer_Remind',
      tokenId: review!.tokenId,
      isBoundary: true,
      boundary: { attachedToNodeId: 'Task_Review', interrupting: true, workItemId: review!.workItemId },
    });
    expect(timer.dueAt.getTime() - T0.getTime()).toBe(3 * DAY);
    expect(h.queue.filter((c) => c.kind === 'TIMER_DUE')).toHaveLength(1);
    expect(h.types()).toContain('TIMER_SCHEDULED');
  });

  it('does not fire before it is due', async () => {
    const h = await start(true);
    h.run(new Date(T0.getTime() + 3 * DAY - 1));
    expect(h.openWorkItems('Task_Review')).toHaveLength(1);
    expect(h.types()).not.toContain('TIMER_FIRED');
  });

  it('interrupting: cancels the task and runs only the boundary path', async () => {
    const h = await start(true);
    const [review] = h.openWorkItems('Task_Review');
    h.run(new Date(T0.getTime() + 3 * DAY));

    expect(h.openWorkItems('Task_Review')).toHaveLength(0);
    expect(h.events).toContainEqual(
      expect.objectContaining({
        type: 'WORK_ITEM_CANCELED',
        payload: expect.objectContaining({ workItemId: review!.workItemId, reason: 'BOUNDARY_TIMER' }),
      })
    );
    expect(h.state.tokens.find((t) => t.tokenId === review!.tokenId)?.status).toBe('CONSUMED');
    expect(h.openWorkItems('Task_Remind')).toHaveLength(1);
    expect(h.state.waits.timers).toHaveLength(0);

    // Completing the canceled task afterwards changes nothing.
    const before = h.state.version;
    h.completeWork(review!.workItemId, new Date(T0.getTime() + 4 * DAY));
    expect(h.state.version).toBe(before);

    const [remind] = h.openWorkItems('Task_Remind');
    h.completeWork(remind!.workItemId, new Date(T0.getTime() + 4 * DAY));
    expect(h.state.status).toBe('COMPLETED');
  });

  it('non-interrupting: runs the boundary path and keeps the task open', async () => {
    const h = await start(false);
    const [review] = h.openWorkItems('Task_Review');
    expect(h.state.waits.timers[0]!.boundary!.interrupting).toBe(false);
    h.run(new Date(T0.getTime() + 3 * DAY));

    expect(h.types()).toContain('TIMER_FIRED');
    expect(h.types()).not.toContain('WORK_ITEM_CANCELED');
    expect(h.openWorkItems('Task_Review')).toHaveLength(1);
    expect(h.openWorkItems('Task_Remind')).toHaveLength(1);

    // Both paths finish; the instance completes only after the last one.
    const [remind] = h.openWorkItems('Task_Remind');
    h.completeWork(remind!.workItemId, new Date(T0.getTime() + 3 * DAY));
    expect(h.state.status).toBe('RUNNING');
    h.completeWork(review!.workItemId, new Date(T0.getTime() + 4 * DAY));
    expect(h.state.status).toBe('COMPLETED');
  });

  it.each([true, false])('completing the task first cancels the timer (interrupting=%s)', async (interrupting) => {
    const h = await start(interrupting);
    const [review] = h.openWorkItems('Task_Review');
    h.completeWork(review!.workItemId, new Date(T0.getTime() + DAY));

    expect(h.state.waits.timers).toHaveLength(0);
    expect(h.types()).toContain('TIMER_CANCELED');
    expect(h.state.status).toBe('COMPLETED');

    // The TIMER_DUE continuation still comes due; it must do nothing.
    const eventsBefore = h.events.length;
    h.run(new Date(T0.getTime() + 10 * DAY));
    expect(h.events).toHaveLength(eventsBefore);
    expect(h.openWorkItems('Task_Remind')).toHaveLength(0);
  });
});

describe('boundary timer validation', () => {
  it('accepts a timer boundary event on a user task', async () => {
    const issues = await validateBpmnXml(bpmn(false));
    expect(issues.filter((i) => i.elementId === 'Timer_Remind')).toEqual([]);
  });

  it('rejects a timer expression the engine cannot compute', async () => {
    const issues = await validateBpmnXml(bpmn(true, 'in drei Tagen'));
    expect(issues).toContainEqual(
      expect.objectContaining({ rule: 'BOUNDARY_TIMER_EXPRESSION', severity: 'error', elementId: 'Timer_Remind' })
    );
  });

  it('rejects a boundary timer without an outgoing flow', async () => {
    const xml = bpmn(true).replace(/<bpmn:sequenceFlow id="F3"[^>]*\/>/, '');
    const issues = await validateBpmnXml(xml);
    expect(issues).toContainEqual(
      expect.objectContaining({ rule: 'NO_ORPHANED_NODES', severity: 'error', elementId: 'Timer_Remind' })
    );
  });

  it('warns about a boundary event the engine never triggers', async () => {
    const xml = bpmn(true).replace(
      /<bpmn:timerEventDefinition>[\s\S]*?<\/bpmn:timerEventDefinition>/,
      '<bpmn:errorEventDefinition/>'
    );
    const issues = await validateBpmnXml(xml);
    expect(issues).toContainEqual(
      expect.objectContaining({ rule: 'BOUNDARY_EVENT_UNSUPPORTED', severity: 'warning', elementId: 'Timer_Remind' })
    );
  });
});
