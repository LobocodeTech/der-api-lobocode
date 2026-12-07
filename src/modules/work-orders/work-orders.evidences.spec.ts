import { BadRequestException, NotFoundException } from '@nestjs/common';
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { WorkOrdersService } from './work-orders.service';

type Proto = {
  substituirEvidencia(
    id: string,
    evidenceId: string,
    file: unknown,
  ): Promise<unknown>;
  removerEvidencia(id: string, evidenceId: string): Promise<unknown>;
  buscarEvidenciaAtiva(
    workOrderId: string,
    evidenceId: string,
  ): Promise<unknown>;
};
const proto = WorkOrdersService.prototype as unknown as Proto;

const EVIDENCIA = {
  id: 'ev-1',
  workOrderId: 'os-1',
  fileId: 'file-1',
  description: 'Foto do poste',
  file: { id: 'file-1', originalName: 'antigo.jpg' },
};
const ARQUIVO = {
  originalname: 'novo.png',
  buffer: Buffer.from('x'),
  size: 1,
  mimetype: 'image/png',
};

const construir = (evidencia: typeof EVIDENCIA | null = EVIDENCIA) => {
  const findFirst = jest.fn<any>().mockResolvedValue(evidencia);
  const fileUpdate = jest.fn<any>().mockResolvedValue({});
  const replaceFile = jest
    .fn<any>()
    .mockResolvedValue({ id: 'file-1', originalName: 'novo.png' });
  const comentario = jest.fn<any>().mockResolvedValue(undefined);
  const detalhes = jest.fn<any>().mockResolvedValue({ id: 'os-1' });

  const service = {
    buscarOrdemPorId: jest.fn<any>().mockResolvedValue({ id: 'os-1' }),
    obterUsuarioLogado: () => ({ id: 'user-1', companyId: 'empresa-1' }),
    prisma: { workOrderEvidence: { findFirst }, file: { update: fileUpdate } },
    filesService: { replaceFile },
    registrarComentarioAutomatico: comentario,
    buscarDetalhesPorId: detalhes,
  } as Record<string, unknown>;
  service.buscarEvidenciaAtiva = proto.buscarEvidenciaAtiva.bind(service);

  return { service, findFirst, fileUpdate, replaceFile, comentario, detalhes };
};

describe('WorkOrdersService - substituir evidência', () => {
  let ctx: ReturnType<typeof construir>;
  beforeEach(() => {
    ctx = construir();
  });

  it('troca o conteúdo do mesmo File e devolve os detalhes da OS', async () => {
    const resultado = await proto.substituirEvidencia.call(
      ctx.service,
      'os-1',
      'ev-1',
      ARQUIVO,
    );

    expect(ctx.replaceFile).toHaveBeenCalledWith('file-1', ARQUIVO, 'user-1');
    expect(ctx.fileUpdate).not.toHaveBeenCalled();
    expect(ctx.comentario).toHaveBeenCalledWith(
      'os-1',
      'Evidência substituída: antigo.jpg → novo.png.',
    );
    expect(resultado).toEqual({ id: 'os-1' });
  });

  it('busca só evidência da própria OS e com arquivo não excluído', async () => {
    await proto.substituirEvidencia.call(ctx.service, 'os-1', 'ev-1', ARQUIVO);

    expect(ctx.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ev-1', workOrderId: 'os-1', file: { deletedAt: null } },
      }),
    );
  });

  it('recusa quando não vem arquivo', async () => {
    await expect(
      proto.substituirEvidencia.call(ctx.service, 'os-1', 'ev-1', undefined),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(ctx.replaceFile).not.toHaveBeenCalled();
  });

  it('recusa evidência inexistente ou já excluída', async () => {
    ctx = construir(null);
    await expect(
      proto.substituirEvidencia.call(ctx.service, 'os-1', 'ev-x', ARQUIVO),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ctx.replaceFile).not.toHaveBeenCalled();
  });
});

describe('WorkOrdersService - excluir evidência', () => {
  it('marca o arquivo com deletedAt (soft delete) e registra na atividade', async () => {
    const ctx = construir();

    const resultado = await proto.removerEvidencia.call(
      ctx.service,
      'os-1',
      'ev-1',
    );

    expect(ctx.fileUpdate).toHaveBeenCalledWith({
      where: { id: 'file-1' },
      data: { deletedAt: expect.any(Date) },
    });
    expect(ctx.replaceFile).not.toHaveBeenCalled();
    expect(ctx.comentario).toHaveBeenCalledWith(
      'os-1',
      'Evidência excluída: antigo.jpg.',
    );
    expect(resultado).toEqual({ id: 'os-1' });
  });

  it('recusa evidência inexistente ou já excluída', async () => {
    const ctx = construir(null);

    await expect(
      proto.removerEvidencia.call(ctx.service, 'os-1', 'ev-x'),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(ctx.fileUpdate).not.toHaveBeenCalled();
  });
});
