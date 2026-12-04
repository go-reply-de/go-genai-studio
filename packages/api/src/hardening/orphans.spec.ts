import express from 'express';
import type { AppConfig } from '@librechat/data-schemas';
import type { HardeningMethods } from './start';
import { createVectorFileDeleter, deleteRagFile } from '~/files/rag';
import { startRetentionMaintenance } from '~/retention';
import { startHardening } from './start';

jest.mock('~/retention', () => ({ startRetentionMaintenance: jest.fn() }));
jest.mock('~/files/rag', () => ({
  ...jest.requireActual('~/files/rag'),
  deleteRagFile: jest.fn().mockResolvedValue(true),
}));
jest.mock('@librechat/data-schemas', () => ({
  ...jest.requireActual('@librechat/data-schemas'),
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

const methods: HardeningMethods = {
  findRolesByNames: jest.fn().mockResolvedValue([]),
  getRoleByName: jest.fn(),
  updateAccessPermissions: jest.fn(),
  updateRoleByName: jest.fn(),
  getFiles: jest.fn(),
};

describe('orphan upload vectors', () => {
  it('are deleted as an unrecorded upload, which the vector deleter accepts', async () => {
    const appConfig = {
      paths: { uploads: '/synthetic/uploads', imageOutput: '/synthetic/images' },
    };
    await startHardening({ app: express(), appConfig: appConfig as AppConfig, methods });

    const deps = (startRetentionMaintenance as jest.Mock).mock.calls[0][1];
    await deps.deleteVectors('synthetic-user', 'synthetic-file');
    const { file } = (deleteRagFile as jest.Mock).mock.calls[0][0];
    expect(file).toEqual({
      file_id: 'synthetic-file',
      embedded: true,
      embeddingOwnersComplete: true,
      unrecordedUpload: true,
    });

    const httpClient = { delete: jest.fn().mockResolvedValue({ status: 200 }), get: jest.fn() };
    const deleter = createVectorFileDeleter({
      baseUrl: 'http://rag.synthetic',
      httpClient: httpClient as never,
      generateToken: () => 'synthetic-token',
    });
    const req = { user: { id: 'synthetic-user' } };
    await expect(deleter(req, file)).resolves.toEqual({ deleted: true });
    await expect(deleter(req, { file_id: 'synthetic-file', embedded: true })).rejects.toThrow(
      'Complete vector ownership must be recorded before deletion',
    );
  });
});
