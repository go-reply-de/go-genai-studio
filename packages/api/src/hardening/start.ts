import { logger, runAsSystem } from '@librechat/data-schemas';
import type { AppConfig } from '@librechat/data-schemas';
import type { Application } from 'express';
import type { CappedRole, RolePermissionCapMethods } from './caps';
import type { StartupConfigFlags } from './config';
import { createLocalMonaco, findMonacoVsDir, LOCAL_MONACO_ROUTE } from './monaco';
import { createStrictBrowserEgress, isStrictBrowserEgress } from './egress';
import { createSpeechAccessGate, isSpeechLocalOnly } from './speech';
import { stripRequestsFromConsoleErrors } from './logs';
import { startRetentionMaintenance } from '~/retention';
import { isFeedbackStoreEnabled } from '~/feedback';
import { createStartupConfigFlags } from './config';
import { applyRolePermissionCaps } from './caps';
import { findAgentFileIds } from './agentFiles';
import { deleteRagFile } from '~/files/rag';
import { isLeader } from '~/cluster';

/** The app's database methods the hardening reads roles and files through. */
export interface HardeningMethods<R extends CappedRole = CappedRole>
  extends RolePermissionCapMethods<R> {
  getFiles: (
    filter: { file_id: { $in: string[] } },
    sortOptions: null,
    selectFields: { file_id: 1 },
  ) => Promise<Array<{ file_id: string }> | null>;
}

export interface HardeningOptions<R extends CappedRole = CappedRole> {
  app: Application;
  appConfig?: AppConfig;
  methods: HardeningMethods<R>;
}

/**
 * Registers the deployment hardening ahead of the routers. Errors always reach the console
 * without their request; every other piece stays off until its env is set:
 * STRICT_BROWSER_EGRESS, SPEECH_LOCAL_ONLY, ROLE_PERMISSION_CAPS and RETENTION_WEEKLY_RESET.
 */
export async function startHardening<R extends CappedRole>({
  app,
  appConfig,
  methods,
}: HardeningOptions<R>): Promise<void> {
  stripRequestsFromConsoleErrors();

  const strictBrowserEgress = isStrictBrowserEgress();
  const speechLocalOnly = isSpeechLocalOnly();
  if (strictBrowserEgress) {
    app.use(createStrictBrowserEgress());
    const monacoDir = findMonacoVsDir();
    if (monacoDir != null) {
      app.use(LOCAL_MONACO_ROUTE, createLocalMonaco(monacoDir));
    } else {
      logger.warn('[hardening] monaco-editor is not installed; the code editor cannot load.');
    }
  }
  if (speechLocalOnly) {
    app.use('/api/files/speech', createSpeechAccessGate());
  }

  const flags: StartupConfigFlags = {
    ...(strictBrowserEgress && { strictBrowserEgress: true }),
    ...(speechLocalOnly && { speechLocalOnly: true }),
    ...(isFeedbackStoreEnabled() && { feedbackTexts: true }),
  };
  if (Object.keys(flags).length > 0) {
    app.use('/api/config', createStartupConfigFlags(flags));
  }

  await runAsSystem(() => applyRolePermissionCaps(methods));

  const uploadsPath = appConfig?.paths?.uploads;
  const imagesPath = appConfig?.paths?.imageOutput;
  if (uploadsPath == null || imagesPath == null) {
    return;
  }
  startRetentionMaintenance(
    { uploadsPath, imagesPath },
    {
      isLeader,
      now: Date.now,
      findStoredFileIds: async (fileIds) => {
        const files = await runAsSystem(() =>
          methods.getFiles({ file_id: { $in: fileIds } }, null, { file_id: 1 }),
        );
        return new Set((files ?? []).map((file) => file.file_id));
      },
      findAgentFileIds: (fileIds) => runAsSystem(() => findAgentFileIds(fileIds)),
      // An orphan never got a files row, so only this upload's own vectors can exist.
      deleteVectors: (userId, fileId) =>
        deleteRagFile({
          userId,
          file: {
            file_id: fileId,
            embedded: true,
            embeddingOwnersComplete: true,
            unrecordedUpload: true,
          },
        }),
    },
  );
}
