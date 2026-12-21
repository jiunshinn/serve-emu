import { SessionChangedError } from "../../device-session-context.ts";
import { HttpBodyError } from "../../request-body.ts";
import { parseSessionPageQuery } from "../../session-api.ts";
import {
  parseSessionReplayMultiplier,
  SessionReplayConflictError,
} from "../../session-recorder.ts";
import {
  clearSessionReplayResponse,
  sessionReplayErrorResponse,
  startSessionReplayResponse,
  stopSessionReplayResponse,
} from "../../session-replay-api.ts";
import { createSessionReplayHandlers } from "../../session-replay-session.ts";
import { deleteCurrent, type Route } from "./helpers.ts";

export function sessionRoutes(): Route[] {
  return [
    {
      method: "GET",
      path: "/api/session",
      handler: async ({ url, deps }) => {
        const { responseMetrics, requestContext, errorResponse } = deps;
        try {
          const query = parseSessionPageQuery(url.searchParams);
          return responseMetrics.response("sessionPage", requestContext.recorder.page(query));
        } catch (err) {
          return errorResponse(err);
        }
      },
    },
    deleteCurrent("/api/session", ({ recorder }) => clearSessionReplayResponse(recorder)),
    {
      method: "GET",
      path: "/api/session/export",
      handler: async ({ deps }) => {
        const { responseMetrics, requestContext } = deps;
        return responseMetrics.response(
          "sessionExport",
          requestContext.recorder.export(),
        );
      },
    },
    {
      method: "POST",
      path: "/api/session/replay",
      handler: async ({ request: req, deps }) => {
        const {
          requestContext,
          readJsonBody,
          MAX_JSON_BODY_BYTES,
          errorResponse,
          sessions,
          enqueueGesture,
          applyLocation,
        } = deps;
        const replayRecorder = requestContext.recorder;
        const replayAdmissionEpoch = replayRecorder.replayAdmissionEpoch;
        let multiplier: number;
        try {
          const payload = await readJsonBody(
            req,
            MAX_JSON_BODY_BYTES,
            requestContext,
          );
          multiplier = parseSessionReplayMultiplier(payload);
        } catch (err) {
          return err instanceof SessionChangedError ||
            err instanceof HttpBodyError
            ? errorResponse(err)
            : sessionReplayErrorResponse(err, "invalid_request");
        }
        const isCurrentReplaySession = () =>
          replayAdmissionEpoch === replayRecorder.replayAdmissionEpoch &&
          replayRecorder === requestContext.recorder &&
          sessions.isCurrent(requestContext);
        const handlers = createSessionReplayHandlers({
          generation: requestContext.generation,
          getGeneration: () => sessions.current.generation,
          setPosture: async (posture, signal) => {
            await deps.device.setFoldPosture(
              requestContext.serial,
              posture,
              AbortSignal.any([signal, requestContext.signal]),
            );
          },
          dispatchGesture: (gesture) =>
            enqueueGesture(
              requestContext,
              gesture,
              "session:replay",
              false,
            ).completion.then(() => {}),
          setLocation: async (fix, signal) => {
            await applyLocation(requestContext, fix, {
              source: "session:replay",
              record: false,
              signal,
              ensureCurrent: () => {
                if (!isCurrentReplaySession()) {
                  throw new SessionReplayConflictError(
                    "device session changed during session replay",
                  );
                }
              },
            });
          },
        });
        return startSessionReplayResponse(
          replayRecorder,
          handlers,
          multiplier,
          isCurrentReplaySession,
        );
      },
    },
    {
      method: "POST",
      path: "/api/session/replay/stop",
      handler: async ({ deps }) => {
        const { requestContext, sessions } = deps;
        const response = await stopSessionReplayResponse(requestContext.recorder);
        if (!sessions.isCurrent(requestContext)) {
          return sessionReplayErrorResponse(
            new SessionReplayConflictError(
              "device session changed while stopping session replay",
            ),
          );
        }
        return response;
      },
    },
  ];
}
