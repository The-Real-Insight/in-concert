import { v4 as uuidv4 } from 'uuid';
import type {
  ProcessInstanceStateDoc,
  ContinuationDoc,
  Token,
  Scope,
  ProcessInstanceEventDoc,
  ContinuationDoc as ContinuationDocType,
  OutboxDoc,
} from '../db/collections';
import type { NormalizedGraph, NodeDef, FlowDef } from '../model/types';
import { classifyTimer, computeNextFire } from '../timers/expressions';

export type TransitionResult = {
  events: ProcessInstanceEventDoc[];
  statePatch: Partial<ProcessInstanceStateDoc>;
  newContinuations: Omit<ContinuationDocType, '_id'>[];
  outbox: Omit<OutboxDoc, '_id'>[];
};

function getOutgoingFlows(graph: NormalizedGraph, nodeId: string): FlowDef[] {
  const flowIds = graph.metadata.outgoingByNode[nodeId] ?? [];
  return flowIds.map((id) => graph.flows[id]).filter(Boolean);
}

function getTargetNode(graph: NormalizedGraph, flowId: string): string | undefined {
  return graph.flows[flowId]?.targetRef;
}

function getIncomingFlows(graph: NormalizedGraph, nodeId: string): FlowDef[] {
  const flowIds = graph.metadata.incomingByNode[nodeId] ?? [];
  return flowIds.map((id) => graph.flows[id]).filter(Boolean);
}

function createTokenAtNodeCont(
  instanceId: string,
  tokenId: string,
  nodeId: string,
  scopeId: string,
  flowId: string | undefined,
  now: Date
) {
  return {
    instanceId,
    dueAt: now,
    kind: 'TOKEN_AT_NODE' as const,
    payload: { tokenId, nodeId, scopeId, ...(flowId && { incomingFlowId: flowId }) },
    status: 'READY' as const,
    attempts: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function applyTransition(
  state: ProcessInstanceStateDoc,
  continuation: ContinuationDoc,
  graph: NormalizedGraph,
  now: Date
): TransitionResult {
  const events: ProcessInstanceEventDoc[] = [];
  const statePatch: Partial<ProcessInstanceStateDoc> = {};
  const newContinuations: Omit<ContinuationDocType, '_id'>[] = [];
  const outbox: Omit<OutboxDoc, '_id'>[] = [];
  let lastSeq = state.lastEventSeq;

  const emit = (type: string, payload: Record<string, unknown>) => {
    lastSeq++;
    events.push({
      instanceId: state._id,
      seq: lastSeq,
      type,
      at: now,
      payload,
    });
  };

  const tokens = [...state.tokens];
  const scopes = [...state.scopes];
  const waits = { ...state.waits };
  const joinArrivals = { ...(state.joinArrivals ?? {}) };

  const patchTokens = (fn: (tokens: Token[]) => Token[]) => {
    statePatch.tokens = fn(tokens);
  };
  const patchScopes = (fn: (scopes: Scope[]) => Scope[]) => {
    statePatch.scopes = fn(scopes);
  };

  const setTokenStatus = (tokenId: string, status: Token['status']) => {
    const idx = tokens.findIndex((t) => t.tokenId === tokenId);
    if (idx >= 0) {
      tokens[idx] = { ...tokens[idx], status };
      patchTokens(() => [...tokens]);
    }
  };

  /** Put a new token on every outgoing flow of `fromNodeId`. */
  const spawnOutgoing = (fromNodeId: string, scopeId: string) => {
    for (const flow of getOutgoingFlows(graph, fromNodeId)) {
      const toNodeId = getTargetNode(graph, flow.id);
      if (!toNodeId) continue;
      const newTokenId = uuidv4();
      emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE' });
      tokens.push({ tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE', createdAt: now });
      newContinuations.push(createTokenAtNodeCont(state._id, newTokenId, toNodeId, scopeId, flow.id, now));
    }
    patchTokens(() => [...tokens]);
  };

  /** Consume `tokenId` at `fromNodeId` and put a new token on every outgoing flow. */
  const advanceToken = (fromNodeId: string, tokenId: string, scopeId: string) => {
    setTokenStatus(tokenId, 'CONSUMED');
    emit('TOKEN_CONSUMED', { tokenId });
    spawnOutgoing(fromNodeId, scopeId);
  };

  /**
   * Arm every timer boundary event attached to `nodeId` when its work item
   * opens. Same mechanism as an intermediate timer: a TimerRef in
   * `waits.timers` plus a TIMER_DUE continuation at the due time.
   */
  const armBoundaryTimers = (nodeId: string, tokenId: string, scopeId: string, workItemId: string) => {
    for (const boundary of Object.values(graph.nodes)) {
      if (boundary.type !== 'boundaryEvent' || boundary.attachedToRef !== nodeId || !boundary.timerDefinition) {
        continue;
      }
      const dueAt = computeNextFire(classifyTimer(boundary.timerDefinition), now);
      const timerId = uuidv4();
      const interrupting = boundary.interrupting !== false;
      waits.timers = [
        ...(waits.timers ?? []),
        {
          timerId,
          nodeId: boundary.id,
          tokenId,
          scopeId,
          dueAt,
          isBoundary: true,
          boundary: { attachedToNodeId: nodeId, interrupting, workItemId },
          createdAt: now,
        },
      ];
      statePatch.waits = waits;
      emit('TIMER_SCHEDULED', { timerId, nodeId: boundary.id, tokenId, dueAt, attachedToNodeId: nodeId, interrupting });
      newContinuations.push({
        instanceId: state._id,
        dueAt,
        kind: 'TIMER_DUE',
        payload: { timerId },
        status: 'READY',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      });
    }
  };

  /** Drop the boundary timers still armed on `tokenId` (its activity is over). */
  const cancelBoundaryTimers = (tokenId: string, exceptTimerId?: string) => {
    const timers = waits.timers ?? [];
    const canceled = timers.filter((t) => t.isBoundary && t.tokenId === tokenId && t.timerId !== exceptTimerId);
    if (canceled.length === 0) return;
    waits.timers = timers.filter((t) => !canceled.includes(t));
    statePatch.waits = waits;
    for (const t of canceled) emit('TIMER_CANCELED', { timerId: t.timerId, nodeId: t.nodeId, tokenId });
  };

  const rootScope = scopes.find((s) => s.kind === 'ROOT');
  const rootScopeId = rootScope?.scopeId;

  if (continuation.kind === 'START') {
    if (tokens.length > 0) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }

    const scopeId = uuidv4();
    emit('INSTANCE_CREATED', { instanceId: state._id });
    emit('SCOPE_CREATED', { scopeId, kind: 'ROOT' });
    patchScopes(() => [...scopes, { scopeId, kind: 'ROOT' }]);

    for (const startNodeId of graph.startNodeIds) {
      const tokenId = uuidv4();
      emit('TOKEN_CREATED', { tokenId, nodeId: startNodeId, scopeId, status: 'ACTIVE' });
      patchTokens((t) => [
        ...t,
        { tokenId, nodeId: startNodeId, scopeId, status: 'ACTIVE', createdAt: now },
      ]);
      newContinuations.push({
        instanceId: state._id,
        dueAt: now,
        kind: 'TOKEN_AT_NODE',
        payload: { tokenId, nodeId: startNodeId, scopeId },
        status: 'READY',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      });
    }

    statePatch.version = state.version + 1;
    statePatch.lastEventSeq = lastSeq;
    statePatch.updatedAt = now;
    return { events, statePatch, newContinuations, outbox };
  }

  if (continuation.kind === 'TOKEN_AT_NODE') {
    const { tokenId, nodeId, scopeId } = continuation.payload as {
      tokenId: string;
      nodeId: string;
      scopeId: string;
    };
    const token = tokens.find((t) => t.tokenId === tokenId);
    if (!token || token.status !== 'ACTIVE') {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }

    const node = graph.nodes[nodeId];
    if (!node) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }

    emit('NODE_ENTERED', { nodeId, tokenId });

    if (node.type === 'startEvent') {
      const outgoingFlows = getOutgoingFlows(graph, nodeId);
      const idx = tokens.findIndex((t) => t.tokenId === tokenId);
      if (idx >= 0) {
        tokens[idx] = { ...tokens[idx], status: 'CONSUMED' };
      }
      emit('TOKEN_CONSUMED', { tokenId });

      for (const flow of outgoingFlows) {
        const toNodeId = getTargetNode(graph, flow.id);
        if (toNodeId) {
          const newTokenId = uuidv4();
          emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE' });
          tokens.push({
            tokenId: newTokenId,
            nodeId: toNodeId,
            scopeId,
            status: 'ACTIVE',
            createdAt: now,
          });
          newContinuations.push(
            createTokenAtNodeCont(state._id, newTokenId, toNodeId, scopeId, flow.id, now)
          );
        }
      }
      patchTokens(() => [...tokens]);
    } else if (node.type === 'endEvent') {
      const idx = tokens.findIndex((t) => t.tokenId === tokenId);
      if (idx >= 0) {
        tokens[idx] = { ...tokens[idx], status: 'CONSUMED' };
        patchTokens(() => tokens);
      }
      emit('TOKEN_CONSUMED', { tokenId });

      const scope = scopes.find((s) => s.scopeId === scopeId);
      const isSubprocessScope = scope?.kind === 'SUBPROCESS';
      const activeOrWaitingInScope = tokens.filter(
        (t) => t.scopeId === scopeId && t.tokenId !== tokenId && (t.status === 'ACTIVE' || t.status === 'WAITING')
      );

      const subprocessNodeId = scope?.nodeId;
      if (isSubprocessScope && subprocessNodeId && activeOrWaitingInScope.length === 0) {
        emit('SCOPE_ENDED', { scopeId, kind: 'SUBPROCESS', nodeId: subprocessNodeId });
        patchScopes(() => scopes.filter((s) => s.scopeId !== scopeId));
        const parentScopeId = scope!.parentScopeId ?? rootScopeId;
        const outgoingFlows = getOutgoingFlows(graph, subprocessNodeId);
        const outFlow = outgoingFlows[0];
        const toNodeId = outFlow ? getTargetNode(graph, outFlow.id) : undefined;
        if (toNodeId && parentScopeId) {
          const newTokenId = uuidv4();
          emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: toNodeId, scopeId: parentScopeId, status: 'ACTIVE' });
          patchTokens((t) => [
            ...t,
            { tokenId: newTokenId, nodeId: toNodeId, scopeId: parentScopeId, status: 'ACTIVE', createdAt: now },
          ]);
          newContinuations.push(
            createTokenAtNodeCont(state._id, newTokenId, toNodeId, parentScopeId, outFlow?.id, now)
          );
        }
      } else if (!isSubprocessScope) {
        const activeOrWaiting = tokens.filter(
          (t) => t.tokenId !== tokenId && (t.status === 'ACTIVE' || t.status === 'WAITING')
        );
        if (activeOrWaiting.length === 0) {
          emit('INSTANCE_COMPLETED', { instanceId: state._id });
          statePatch.status = 'COMPLETED';
        }
      }
    } else if (node.type === 'subProcess') {
      const startIds = graph.subprocessStartNodeIds?.[nodeId];
      if (!startIds?.length) {
        // External sub-process: a <bpmn:subProcess> with no inner start event but
        // carrying extensions (typically `tri:toolId`) is an opaque pointer to a
        // separately deployed process. The engine cannot walk a body it does not
        // have, so it emits a work item and a CALLBACK_WORK with kind=subProcess.
        // The host's onSubProcess handler is responsible for starting the child
        // instance and, on child terminal, calling completeExternalTask().
        const hasExtensions = node.extensions && Object.keys(node.extensions).length > 0;
        if (!hasExtensions) {
          // Empty sub-process with no extensions: nothing to dispatch, nothing to
          // walk. Preserve the legacy silent no-op for backwards compatibility.
          return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
        }

        // Multi-instance external sub-process: emit a resolve callback first;
        // host calls submitMultiInstanceData(items) → engine then fans out into
        // N SUB_PROCESS work items via the MULTI_INSTANCE_RESOLVED handler
        // (mirrors the serviceTask / userTask MI path below).
        const multiInstance = (node as NodeDef & { multiInstance?: { data?: string } }).multiInstance;
        if (multiInstance) {
          const idx = tokens.findIndex((t) => t.tokenId === tokenId);
          if (idx >= 0) {
            tokens[idx] = { ...tokens[idx], status: 'CONSUMED' };
            patchTokens(() => tokens);
          }
          emit('TOKEN_CONSUMED', { tokenId });

          const miKey = `${nodeId}-${scopeId}`;
          const miPending = { ...(state.multiInstancePending ?? {}) };
          miPending[miKey] = { nodeId, scopeId, parentTokenId: tokenId, totalItems: 0, completedCount: 0 };
          statePatch.multiInstancePending = miPending;

          outbox.push({
            instanceId: state._id,
            rootInstanceId: state._id,
            kind: 'CALLBACK_MULTI_INSTANCE_RESOLVE',
            destination: { url: '' },
            payload: {
              instanceId: state._id,
              nodeId,
              tokenId,
              scopeId,
              kind: 'subProcess' as const,
              ...(node.name != null && { name: node.name }),
              ...(node.laneRef != null && { lane: node.laneRef }),
              ...(node.roleId != null && { roleId: node.roleId }),
              ...(node.extensions && Object.keys(node.extensions).length > 0 && { extensions: node.extensions }),
              ...(node.extensions?.['tri:multiInstanceData'] != null && {
                multiInstanceData: node.extensions['tri:multiInstanceData'],
              }),
              ...(node.extensions?.['tri:parameterOverwrites'] != null && {
                parameterOverwrites: node.extensions['tri:parameterOverwrites'],
              }),
            },
            status: 'READY',
            attempts: 0,
            nextAttemptAt: now,
            idempotencyKey: `mi-resolve-${miKey}`,
            createdAt: now,
            updatedAt: now,
          } as Omit<OutboxDoc, '_id'>);

          statePatch.version = state.version + 1;
          statePatch.lastEventSeq = lastSeq;
          statePatch.updatedAt = now;
          return { events, statePatch, newContinuations, outbox };
        }

        const workItemId = uuidv4();
        const idx = tokens.findIndex((t) => t.tokenId === tokenId);
        if (idx >= 0) {
          tokens[idx] = { ...tokens[idx], status: 'WAITING' };
          patchTokens(() => tokens);
        }

        waits.workItems = [
          ...waits.workItems,
          {
            workItemId,
            nodeId,
            tokenId,
            scopeId,
            kind: 'SUB_PROCESS',
            status: 'OPEN',
            createdAt: now,
          },
        ];
        statePatch.waits = waits;

        emit('WORK_ITEM_CREATED', { workItemId, nodeId, tokenId, scopeId });

        outbox.push({
          instanceId: state._id,
          rootInstanceId: state._id,
          kind: 'CALLBACK_WORK',
          destination: { url: '' },
          payload: {
            workItemId,
            instanceId: state._id,
            nodeId,
            tokenId,
            scopeId,
            kind: 'subProcess' as const,
            ...(node.name != null && { name: node.name }),
            ...(node.laneRef != null && { lane: node.laneRef }),
            ...(node.roleId != null && { roleId: node.roleId }),
            ...(node.extensions && Object.keys(node.extensions).length > 0 && {
              extensions: node.extensions,
            }),
            ...(node.extensions?.['tri:parameterOverwrites'] != null && {
              parameterOverwrites: node.extensions['tri:parameterOverwrites'],
            }),
          },
          status: 'READY',
          attempts: 0,
          nextAttemptAt: now,
          idempotencyKey: `subprocess-${workItemId}`,
          createdAt: now,
          updatedAt: now,
        } as Omit<OutboxDoc, '_id'>);

        statePatch.version = state.version + 1;
        statePatch.lastEventSeq = lastSeq;
        statePatch.updatedAt = now;
        return { events, statePatch, newContinuations, outbox };
      }
      const newScopeId = uuidv4();
      emit('SCOPE_CREATED', { scopeId: newScopeId, kind: 'SUBPROCESS', nodeId, parentScopeId: scopeId });
      patchScopes(() => [...scopes, { scopeId: newScopeId, kind: 'SUBPROCESS' as const, nodeId, parentScopeId: scopeId }]);
      const idx = tokens.findIndex((t) => t.tokenId === tokenId);
      if (idx >= 0) {
        tokens[idx] = { ...tokens[idx], status: 'CONSUMED' };
        patchTokens(() => tokens);
      }
      emit('TOKEN_CONSUMED', { tokenId });
      for (const startNodeId of startIds) {
        const flowIds = getIncomingFlows(graph, startNodeId);
        const flowId = flowIds[0]?.id;
        const newTokenId = uuidv4();
        emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: startNodeId, scopeId: newScopeId, status: 'ACTIVE' });
        patchTokens((t) => [
          ...t,
          { tokenId: newTokenId, nodeId: startNodeId, scopeId: newScopeId, status: 'ACTIVE', createdAt: now },
        ]);
        newContinuations.push(
          createTokenAtNodeCont(state._id, newTokenId, startNodeId, newScopeId, flowId, now)
        );
      }
    } else if (node.type === 'serviceTask' || node.type === 'userTask') {
      const multiInstance = (node as NodeDef & { multiInstance?: { data?: string } }).multiInstance;

      if (multiInstance) {
        // Multi-instance: emit resolve callback; user calls submitMultiInstanceData to continue
        const idx = tokens.findIndex((t) => t.tokenId === tokenId);
        if (idx >= 0) {
          tokens[idx] = { ...tokens[idx], status: 'CONSUMED' };
          patchTokens(() => tokens);
        }
        emit('TOKEN_CONSUMED', { tokenId });

        const miKey = `${nodeId}-${scopeId}`;
        const miPending = { ...(state.multiInstancePending ?? {}) };
        miPending[miKey] = { nodeId, scopeId, parentTokenId: tokenId, totalItems: 0, completedCount: 0 };
        statePatch.multiInstancePending = miPending;

        outbox.push({
          instanceId: state._id,
          rootInstanceId: state._id,
          kind: 'CALLBACK_MULTI_INSTANCE_RESOLVE',
          destination: { url: '' },
        payload: {
          instanceId: state._id,
            nodeId,
            tokenId,
            scopeId,
            kind: node.type,
            ...(node.name != null && { name: node.name }),
            ...(node.laneRef != null && { lane: node.laneRef }),
            ...(node.roleId != null && { roleId: node.roleId }),
            ...(node.extensions && Object.keys(node.extensions).length > 0 && { extensions: node.extensions }),
            ...(node.extensions?.['tri:multiInstanceData'] != null && {
              multiInstanceData: node.extensions['tri:multiInstanceData'],
            }),
            ...(node.extensions?.['tri:parameterOverwrites'] != null && {
              parameterOverwrites: node.extensions['tri:parameterOverwrites'],
            }),
          },
          status: 'READY',
          attempts: 0,
          nextAttemptAt: now,
          idempotencyKey: `mi-resolve-${miKey}`,
          createdAt: now,
          updatedAt: now,
        } as Omit<OutboxDoc, '_id'>);
      } else {
        // Single-instance: create one work item
        const workItemId = uuidv4();
        const idx = tokens.findIndex((t) => t.tokenId === tokenId);
        if (idx >= 0) {
          tokens[idx] = { ...tokens[idx], status: 'WAITING' };
          patchTokens(() => tokens);
        }

        waits.workItems = [
          ...waits.workItems,
          {
            workItemId,
            nodeId,
            tokenId,
            scopeId,
            kind: node.type === 'serviceTask' ? 'SERVICE_TASK' : 'USER_TASK',
            status: 'OPEN',
            createdAt: now,
          },
        ];
        statePatch.waits = waits;

        emit('WORK_ITEM_CREATED', { workItemId, nodeId, tokenId, scopeId });

        outbox.push({
          instanceId: state._id,
          rootInstanceId: state._id,
          kind: 'CALLBACK_WORK',
          destination: { url: '' },
          payload: {
            workItemId,
            nodeId,
            tokenId,
            scopeId,
            kind: node.type,
            ...(node.name != null && { name: node.name }),
            ...(node.laneRef != null && { lane: node.laneRef }),
            ...(node.roleId != null && { roleId: node.roleId }),
            ...(node.extensions && Object.keys(node.extensions).length > 0 && { extensions: node.extensions }),
            ...(node.extensions?.['tri:multiInstanceData'] != null && {
              multiInstanceData: node.extensions['tri:multiInstanceData'],
            }),
            ...(node.extensions?.['tri:parameterOverwrites'] != null && {
              parameterOverwrites: node.extensions['tri:parameterOverwrites'],
            }),
          },
          status: 'READY',
          attempts: 0,
          nextAttemptAt: now,
          idempotencyKey: workItemId,
          createdAt: now,
          updatedAt: now,
        } as Omit<OutboxDoc, '_id'>);
        armBoundaryTimers(nodeId, tokenId, scopeId, workItemId);
      }
    } else if (node.type === 'exclusiveGateway') {
      const outgoing = getOutgoingFlows(graph, nodeId);
      const incoming = getIncomingFlows(graph, nodeId);
      const isSplit = outgoing.length > 1;
      if (isSplit) {
        const decisionId = uuidv4();
        const optionsHash = outgoing.map((f) => f.id).sort().join('|');
        const idx = tokens.findIndex((t) => t.tokenId === tokenId);
        if (idx >= 0) tokens[idx] = { ...tokens[idx], status: 'WAITING' };
        patchTokens(() => tokens);
        waits.decisions = [
          ...waits.decisions,
          {
            decisionId,
            kind: 'XOR_SPLIT',
            nodeId,
            tokenId,
            scopeId,
            optionsHash,
            createdAt: now,
          },
        ];
        statePatch.waits = waits;
        emit('DECISION_REQUESTED', { decisionId, nodeId, tokenId, kind: 'XOR_SPLIT' });
        const defaultFlowId = (node as NodeDef & { defaultFlowId?: string }).defaultFlowId;
        const transitions = outgoing.map((f) => {
          const toNodeId = getTargetNode(graph, f.id);
          const targetNode = toNodeId ? graph.nodes[toNodeId] : undefined;
          return {
            flowId: f.id,
            name: f.name,
            conditionExpression: f.conditionExpression,
            isDefault: f.id === defaultFlowId,
            toNodeId,
            targetNodeName: targetNode?.name,
            targetNodeType: targetNode?.type,
            ...(f.selfAttrs ? { attrs: f.selfAttrs } : {}),
          };
        });
        outbox.push({
          instanceId: state._id,
          rootInstanceId: state._id,
          kind: 'CALLBACK_DECISION',
          destination: { url: '' },
          payload: {
            type: 'DECISION_REQUIRED',
            decisionId,
            idempotencyKey: decisionId,
            instanceId: state._id,
            nodeId,
            tokenId,
            scopeId,
            expectedStateVersion: state.version,
            gateway: {
              id: nodeId,
              name: node.name,
              type: node.type,
            },
            transitions,
            evaluation: {
              kind: 'XOR_SPLIT',
              outgoing: outgoing.map((f) => {
                const tn = getTargetNode(graph, f.id);
                return {
                  flowId: f.id,
                  toNodeId: tn,
                  isDefault: f.id === defaultFlowId,
                  name: f.name,
                  conditionExpression: f.conditionExpression,
                  targetNodeName: tn ? graph.nodes[tn]?.name : undefined,
                };
              }),
            },
          },
          status: 'READY',
          attempts: 0,
          nextAttemptAt: now,
          idempotencyKey: decisionId,
          createdAt: now,
          updatedAt: now,
        } as Omit<OutboxDoc, '_id'>);
      } else {
        const outgoingFlow = outgoing[0];
        const toNodeId = outgoingFlow ? getTargetNode(graph, outgoingFlow.id) : undefined;
        const idx = tokens.findIndex((t) => t.tokenId === tokenId);
        if (idx >= 0) tokens[idx] = { ...tokens[idx], status: 'CONSUMED' };
        patchTokens(() => tokens);
        emit('TOKEN_CONSUMED', { tokenId });
        if (toNodeId) {
          const newTokenId = uuidv4();
          emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE' });
          patchTokens((t) => [
            ...t,
            { tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE', createdAt: now },
          ]);
          newContinuations.push(
            createTokenAtNodeCont(state._id, newTokenId, toNodeId, scopeId, incoming[0]?.id, now)
          );
        }
      }
    } else if (node.type === 'parallelGateway') {
      const outgoing = getOutgoingFlows(graph, nodeId);
      const incoming = getIncomingFlows(graph, nodeId);
      const isSplit = outgoing.length > 1;
      const incomingFlowId = (continuation.payload as { incomingFlowId?: string }).incomingFlowId;
      if (isSplit) {
        const idx = tokens.findIndex((t) => t.tokenId === tokenId);
        if (idx >= 0) tokens[idx] = { ...tokens[idx], status: 'CONSUMED' };
        emit('TOKEN_CONSUMED', { tokenId });
        for (const flow of outgoing) {
          const toNodeId = getTargetNode(graph, flow.id);
          if (toNodeId) {
            const newTokenId = uuidv4();
            emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE' });
            tokens.push({
              tokenId: newTokenId,
              nodeId: toNodeId,
              scopeId,
              status: 'ACTIVE',
              createdAt: now,
            });
            newContinuations.push(
              createTokenAtNodeCont(state._id, newTokenId, toNodeId, scopeId, flow.id, now)
            );
          }
        }
        patchTokens(() => [...tokens]);
      } else {
        const flowId = incomingFlowId ?? incoming[0]?.id;
        if (!flowId) {
          return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
        }
        if (!joinArrivals[nodeId]) joinArrivals[nodeId] = {};
        if (!joinArrivals[nodeId][scopeId]) joinArrivals[nodeId][scopeId] = {};
        joinArrivals[nodeId][scopeId][flowId] = tokenId;
        statePatch.joinArrivals = joinArrivals;
        const incomingFlows = getIncomingFlows(graph, nodeId);
        statePatch.version = state.version + 1;
        statePatch.lastEventSeq = lastSeq;
        statePatch.updatedAt = now;
        const requiredFlowIds = incomingFlows.map((f) => f.id);
        const arrived = Object.keys(joinArrivals[nodeId][scopeId]);
        const allArrived = requiredFlowIds.every((id) => arrived.includes(id));
        if (allArrived) {
          const tokenIdsToConsume = requiredFlowIds.map((fid) => joinArrivals[nodeId][scopeId][fid]);
          for (const tid of tokenIdsToConsume) {
            const i = tokens.findIndex((t) => t.tokenId === tid);
            if (i >= 0) tokens[i] = { ...tokens[i], status: 'CONSUMED' };
          }
          patchTokens(() => tokens);
          emit('TOKEN_CONSUMED', { tokenIds: tokenIdsToConsume });
          delete joinArrivals[nodeId][scopeId];
          if (Object.keys(joinArrivals[nodeId]).length === 0) delete joinArrivals[nodeId];
          statePatch.joinArrivals = Object.keys(joinArrivals).length > 0 ? joinArrivals : undefined;
          const outFlow = outgoing[0];
          const toNodeId = outFlow ? getTargetNode(graph, outFlow.id) : undefined;
          if (toNodeId) {
            const newTokenId = uuidv4();
            emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE' });
            patchTokens((t) => [
              ...t,
              { tokenId: newTokenId, nodeId: toNodeId, scopeId, status: 'ACTIVE', createdAt: now },
            ]);
            newContinuations.push(
              createTokenAtNodeCont(state._id, newTokenId, toNodeId, scopeId, outFlow.id, now)
            );
          }
        }
      }
    } else if (node.type === 'intermediateCatchEvent' && node.timerDefinition) {
      // Wait until the timer is due. The TIMER_DUE continuation carries the
      // due time; the claim loop only picks it up once dueAt <= now.
      const expr = classifyTimer(node.timerDefinition);
      const dueAt = computeNextFire(expr, now);
      const timerId = uuidv4();
      setTokenStatus(tokenId, 'WAITING');
      waits.timers = [
        ...(waits.timers ?? []),
        { timerId, nodeId, tokenId, scopeId, dueAt, isBoundary: false, createdAt: now },
      ];
      statePatch.waits = waits;
      emit('TIMER_SCHEDULED', { timerId, nodeId, tokenId, dueAt });
      newContinuations.push({
        instanceId: state._id,
        dueAt,
        kind: 'TIMER_DUE',
        payload: { timerId },
        status: 'READY',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      });
    } else if (node.type === 'intermediateCatchEvent' && node.messageRef) {
      // Wait until the host delivers a message with this name (deliverMessage).
      const subscriptionId = uuidv4();
      setTokenStatus(tokenId, 'WAITING');
      waits.messageSubs = [
        ...(waits.messageSubs ?? []),
        { subscriptionId, messageName: node.messageRef, nodeId, tokenId, scopeId, createdAt: now },
      ];
      statePatch.waits = waits;
      emit('MESSAGE_SUBSCRIBED', { subscriptionId, messageName: node.messageRef, nodeId, tokenId });
    } else if (node.type === 'intermediateThrowEvent') {
      // A throw event without a handler is a pass-through (BPMN "none" event or
      // a milestone); nothing is sent.
      advanceToken(nodeId, tokenId, scopeId);
    } else {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }

    statePatch.version = state.version + 1;
    statePatch.lastEventSeq = lastSeq;
    statePatch.updatedAt = now;
    return { events, statePatch, newContinuations, outbox };
  }

  if (continuation.kind === 'TIMER_DUE') {
    const { timerId } = continuation.payload as { timerId: string };
    const timer = (waits.timers ?? []).find((t) => t.timerId === timerId);
    if (!timer || state.status !== 'RUNNING') {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }
    waits.timers = (waits.timers ?? []).filter((t) => t.timerId !== timerId);
    statePatch.waits = waits;
    if (timer.isBoundary && timer.boundary) {
      const { interrupting, attachedToNodeId } = timer.boundary;
      const workItem = waits.workItems.find((w) => w.tokenId === timer.tokenId && w.status === 'OPEN');
      if (!workItem) {
        // The activity ended without canceling its timer: nothing to fire.
        emit('TIMER_CANCELED', { timerId, nodeId: timer.nodeId, tokenId: timer.tokenId });
      } else {
        emit('TIMER_FIRED', {
          timerId,
          nodeId: timer.nodeId,
          tokenId: timer.tokenId,
          attachedToNodeId,
          interrupting,
        });
        emit('BOUNDARY_TRIGGERED', { nodeId: timer.nodeId, attachedToNodeId, interrupting });
        if (interrupting) {
          // Interrupting: the activity ends here, its work item is canceled
          // and only the boundary path continues.
          waits.workItems = waits.workItems.filter((w) => w.workItemId !== workItem.workItemId);
          emit('WORK_ITEM_CANCELED', {
            workItemId: workItem.workItemId,
            nodeId: workItem.nodeId,
            reason: 'BOUNDARY_TIMER',
            boundaryNodeId: timer.nodeId,
          });
          setTokenStatus(timer.tokenId, 'CONSUMED');
          emit('TOKEN_CONSUMED', { tokenId: timer.tokenId });
          cancelBoundaryTimers(timer.tokenId);
        }
        // Non-interrupting: the activity stays open, the boundary path runs beside it.
        spawnOutgoing(timer.nodeId, timer.scopeId);
      }
    } else {
      emit('TIMER_FIRED', { timerId, nodeId: timer.nodeId, tokenId: timer.tokenId });
      advanceToken(timer.nodeId, timer.tokenId, timer.scopeId);
    }
    statePatch.version = state.version + 1;
    statePatch.lastEventSeq = lastSeq;
    statePatch.updatedAt = now;
    return { events, statePatch, newContinuations, outbox };
  }

  if (continuation.kind === 'MESSAGE') {
    const { messageName, messageId, data } = continuation.payload as {
      messageName: string;
      messageId: string;
      data?: Record<string, unknown>;
    };
    if (state.status !== 'RUNNING' || (state.dedupe.processedMessageIds ?? []).includes(messageId)) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }
    statePatch.dedupe = {
      ...state.dedupe,
      processedMessageIds: [...(state.dedupe.processedMessageIds ?? []), messageId].slice(-1000),
    };
    // Oldest subscription first: with two waiting tokens for the same name,
    // the one that has waited longest receives the message.
    const sub = (waits.messageSubs ?? []).find((s) => s.messageName === messageName);
    if (!sub) {
      // No buffering: a message nobody waits for is dropped, and says so.
      emit('MESSAGE_DISCARDED', { messageName, messageId });
    } else {
      waits.messageSubs = (waits.messageSubs ?? []).filter((s) => s.subscriptionId !== sub.subscriptionId);
      statePatch.waits = waits;
      emit('MESSAGE_RECEIVED', {
        messageName,
        messageId,
        nodeId: sub.nodeId,
        tokenId: sub.tokenId,
        ...(data && { data }),
      });
      advanceToken(sub.nodeId, sub.tokenId, sub.scopeId);
    }
    statePatch.version = state.version + 1;
    statePatch.lastEventSeq = lastSeq;
    statePatch.updatedAt = now;
    return { events, statePatch, newContinuations, outbox };
  }

  if (continuation.kind === 'WORK_COMPLETED') {
    const pl = continuation.payload as {
      workItemId: string;
      completedBy?: string;
      completedByDetails?: { email: string; firstName?: string; lastName?: string; phone?: string; photoUrl?: string };
    };
    const { workItemId } = pl;
    const workItem = waits.workItems.find((w) => w.workItemId === workItemId && w.status === 'OPEN');
    if (!workItem) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }

    const outgoingFlows = getOutgoingFlows(graph, workItem.nodeId);
    const toNodeId = outgoingFlows[0] ? getTargetNode(graph, outgoingFlows[0].id) : undefined;

    waits.workItems = waits.workItems.filter((w) => w.workItemId !== workItemId);
    statePatch.waits = waits;

    const tokenIdx = tokens.findIndex((t) => t.tokenId === workItem.tokenId);
    if (tokenIdx >= 0) {
      tokens[tokenIdx] = { ...tokens[tokenIdx], status: 'CONSUMED' };
      patchTokens(() => tokens);
    }
    emit('TOKEN_CONSUMED', { tokenId: workItem.tokenId });
    cancelBoundaryTimers(workItem.tokenId);
    const workCompletedPayload: Record<string, unknown> = { workItemId, nodeId: workItem.nodeId };
    if (pl.completedBy != null) workCompletedPayload.completedBy = pl.completedBy;
    if (pl.completedByDetails != null) workCompletedPayload.completedByDetails = pl.completedByDetails;
    emit('WORK_ITEM_COMPLETED', workCompletedPayload);

    const miKey = workItem.multiInstanceKey;
    let shouldCreateOutgoing = true;
    if (miKey) {
      const miPending = { ...(state.multiInstancePending ?? {}) };
      const entry = miPending[miKey];
      if (entry) {
        const newCount = entry.completedCount + 1;
        if (newCount < entry.totalItems) {
          miPending[miKey] = { ...entry, completedCount: newCount };
          shouldCreateOutgoing = false;
        } else {
          delete miPending[miKey];
        }
        statePatch.multiInstancePending = Object.keys(miPending).length > 0 ? miPending : undefined;
      }
    }

    if (shouldCreateOutgoing && toNodeId) {
      const flowId = outgoingFlows[0]?.id;
      const newTokenId = uuidv4();
      emit('TOKEN_CREATED', {
        tokenId: newTokenId,
        nodeId: toNodeId,
        scopeId: workItem.scopeId,
        status: 'ACTIVE',
      });
      patchTokens((t) => [
        ...t,
        {
          tokenId: newTokenId,
          nodeId: toNodeId,
          scopeId: workItem.scopeId,
          status: 'ACTIVE',
          createdAt: now,
        },
      ]);
      newContinuations.push(
        createTokenAtNodeCont(state._id, newTokenId, toNodeId, workItem.scopeId, flowId, now)
      );
    }

    statePatch.version = state.version + 1;
    statePatch.dedupe = {
      ...state.dedupe,
      completedWorkItemIds: [...state.dedupe.completedWorkItemIds, workItemId].slice(-1000),
    };
    statePatch.lastEventSeq = lastSeq;
    statePatch.updatedAt = now;
    return { events, statePatch, newContinuations, outbox };
  }

  if (continuation.kind === 'MULTI_INSTANCE_RESOLVED') {
    const pl = continuation.payload as { nodeId: string; tokenId: string; scopeId: string; items: unknown[] };
    const { nodeId, scopeId, items } = pl;
    const miKey = `${nodeId}-${scopeId}`;
    const miPending = { ...(state.multiInstancePending ?? {}) };
    const entry = miPending[miKey];
    if (!entry || !Array.isArray(items) || items.length === 0) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }

    const node = graph.nodes[nodeId];
    if (
      !node ||
      (node.type !== 'serviceTask' && node.type !== 'userTask' && node.type !== 'subProcess')
    ) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }

    const totalItems = items.length;
    entry.totalItems = totalItems;

    const workItemKind: 'SERVICE_TASK' | 'USER_TASK' | 'SUB_PROCESS' =
      node.type === 'serviceTask'
        ? 'SERVICE_TASK'
        : node.type === 'userTask'
        ? 'USER_TASK'
        : 'SUB_PROCESS';
    // CALLBACK_WORK payload's `kind` is the BPMN node type (camelCase),
    // distinct from the work-item `kind` (uppercase enum).
    const payloadKind = node.type;

    const newWorkItems: typeof waits.workItems = [];
    const newTokens: Token[] = [];

    for (let i = 0; i < totalItems; i++) {
      const workItemId = uuidv4();
      const childTokenId = uuidv4();
      newWorkItems.push({
        workItemId,
        nodeId,
        tokenId: childTokenId,
        scopeId,
        kind: workItemKind,
        status: 'OPEN',
        createdAt: now,
        executionIndex: i,
        multiInstanceKey: miKey,
      });
      newTokens.push({ tokenId: childTokenId, nodeId, scopeId, status: 'WAITING', createdAt: now });
      emit('TOKEN_CREATED', { tokenId: childTokenId, nodeId, scopeId, status: 'WAITING' });
      emit('WORK_ITEM_CREATED', { workItemId, nodeId, tokenId: childTokenId, scopeId });

      outbox.push({
        instanceId: state._id,
        rootInstanceId: state._id,
        kind: 'CALLBACK_WORK',
        destination: { url: '' },
        payload: {
          workItemId,
          // subProcess CALLBACK_WORK carries the parent instanceId in its
          // payload (matches the single-instance external sub-process path).
          ...(node.type === 'subProcess' ? { instanceId: state._id } : {}),
          nodeId,
          tokenId: childTokenId,
          scopeId,
          kind: payloadKind,
          executionIndex: i,
          loopCounter: i + 1,
          totalItems,
          ...(node.name != null && { name: node.name }),
          ...(node.laneRef != null && { lane: node.laneRef }),
          ...(node.roleId != null && { roleId: node.roleId }),
          ...(node.extensions && Object.keys(node.extensions).length > 0 && { extensions: node.extensions }),
          ...(node.extensions?.['tri:multiInstanceData'] != null && {
            multiInstanceData: node.extensions['tri:multiInstanceData'],
          }),
          ...(node.extensions?.['tri:parameterOverwrites'] != null && {
            parameterOverwrites: node.extensions['tri:parameterOverwrites'],
          }),
        },
        status: 'READY',
        attempts: 0,
        nextAttemptAt: now,
        idempotencyKey: workItemId,
        createdAt: now,
        updatedAt: now,
      } as Omit<OutboxDoc, '_id'>);
    }

    waits.workItems = [...waits.workItems, ...newWorkItems];
    statePatch.waits = waits;
    patchTokens((t) => [...t, ...newTokens]);
    statePatch.multiInstancePending = miPending;

    statePatch.version = state.version + 1;
    statePatch.lastEventSeq = lastSeq;
    statePatch.updatedAt = now;
    return { events, statePatch, newContinuations, outbox };
  }

  if (continuation.kind === 'DECISION_RECORDED') {
    const { decisionId, selectedFlowIds } = continuation.payload as {
      decisionId: string;
      selectedFlowIds: string[];
    };
    const decision = waits.decisions.find((d) => d.decisionId === decisionId);
    if (!decision) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }
    if (decision.kind !== 'XOR_SPLIT') {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }
    const flowId = selectedFlowIds[0];
    if (!flowId) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }
    const toNodeId = getTargetNode(graph, flowId);
    if (!toNodeId) {
      return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
    }
    waits.decisions = waits.decisions.filter((d) => d.decisionId !== decisionId);
    statePatch.waits = waits;
    const tokenIdx = tokens.findIndex((t) => t.tokenId === decision.tokenId);
    if (tokenIdx >= 0) tokens[tokenIdx] = { ...tokens[tokenIdx], status: 'CONSUMED' };
    patchTokens(() => tokens);
    emit('DECISION_RECORDED', { decisionId, selectedFlowIds });
    emit('TOKEN_CONSUMED', { tokenId: decision.tokenId });
    const newTokenId = uuidv4();
    emit('TOKEN_CREATED', { tokenId: newTokenId, nodeId: toNodeId, scopeId: decision.scopeId, status: 'ACTIVE' });
    patchTokens((t) => [
      ...t,
      { tokenId: newTokenId, nodeId: toNodeId, scopeId: decision.scopeId, status: 'ACTIVE', createdAt: now },
    ]);
    newContinuations.push(
      createTokenAtNodeCont(state._id, newTokenId, toNodeId, decision.scopeId, flowId, now)
    );
    statePatch.version = state.version + 1;
    statePatch.dedupe = {
      ...state.dedupe,
      recordedDecisionIds: [...state.dedupe.recordedDecisionIds, decisionId].slice(-1000),
    };
    statePatch.lastEventSeq = lastSeq;
    statePatch.updatedAt = now;
    return { events, statePatch, newContinuations, outbox };
  }

  return { events: [], statePatch: {}, newContinuations: [], outbox: [] };
}
