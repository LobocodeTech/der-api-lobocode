import { describe, expect, it, jest } from '@jest/globals';
import { FilesService } from './files.service';

const ATUAL = {
  id: 'file-1',
  companyId: 'empresa-1',
  fileName: 'companies/empresa-1/111-antigo.jpg',
};
const ARQUIVO = {
  originalname: 'novo.png',
  buffer: Buffer.from('x'),
  size: 1,
  mimetype: 'image/png',
};

const construir = (
  opts: { updateFalha?: boolean; removeFalha?: boolean } = {},
) => {
  const putObject = jest.fn<any>().mockResolvedValue(undefined);
  const removeObject = jest
    .fn<any>()
    .mockImplementation(async (_b: string, path: string) => {
      if (opts.removeFalha && path === ATUAL.fileName)
        throw new Error('minio fora');
    });
  const update = jest.fn<any>().mockImplementation(async ({ data }: any) => {
    if (opts.updateFalha) throw new Error('banco fora');
    return { id: 'file-1', ...data };
  });

  const service = Object.create(FilesService.prototype) as Record<
    string,
    unknown
  >;
  Object.assign(service, {
    bucketName: 'der',
    publicMinioBaseUrl: 'http://minio',
    minioClient: { putObject, removeObject },
    prisma: { file: { update } },
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    getFileById: jest.fn<any>().mockResolvedValue(ATUAL),
  });
  const replaceFile = (FilesService.prototype as any).replaceFile.bind(
    service,
  ) as (id: string, file: unknown, uploadedBy?: string) => Promise<any>;

  return {
    replaceFile,
    putObject,
    removeObject,
    update,
    logger: service.logger as any,
  };
};

describe('FilesService.replaceFile', () => {
  it('grava o novo, atualiza o mesmo registro e apaga o objeto antigo', async () => {
    const ctx = construir();

    const resultado = await ctx.replaceFile('file-1', ARQUIVO, 'user-1');

    const novoPath = ctx.putObject.mock.calls[0][1] as string;
    expect(novoPath).toMatch(/^companies\/empresa-1\/\d+-novo\.png$/);
    expect(novoPath).not.toBe(ATUAL.fileName);
    expect(ctx.update).toHaveBeenCalledWith({
      where: { id: 'file-1' },
      data: expect.objectContaining({
        originalName: 'novo.png',
        fileName: novoPath,
        mimeType: 'image/png',
        url: `http://minio/der/${novoPath}`,
        uploadedBy: 'user-1',
      }),
    });
    expect(ctx.removeObject).toHaveBeenCalledWith('der', ATUAL.fileName);
    expect(resultado.id).toBe('file-1');
  });

  it('se o banco falhar, apaga o objeto novo e mantém o antigo', async () => {
    const ctx = construir({ updateFalha: true });

    await expect(ctx.replaceFile('file-1', ARQUIVO)).rejects.toThrow(
      'banco fora',
    );

    const novoPath = ctx.putObject.mock.calls[0][1];
    expect(ctx.removeObject).toHaveBeenCalledWith('der', novoPath);
    expect(ctx.removeObject).not.toHaveBeenCalledWith('der', ATUAL.fileName);
  });

  it('se apagar o antigo falhar, a troca vale e só registra aviso', async () => {
    const ctx = construir({ removeFalha: true });

    const resultado = await ctx.replaceFile('file-1', ARQUIVO);

    expect(resultado.originalName).toBe('novo.png');
    expect(ctx.logger.warn).toHaveBeenCalled();
  });
});
