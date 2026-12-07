import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  Optional,
  Scope,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import {
  AssetType,
  FileType,
  PlanningExecutionStatus,
  Prisma,
  Roles,
  WorkOrderCorrectiveSlaStatus,
  WorkOrderPriority,
  WorkOrderSlaStatus,
  WorkOrderStatus,
  WorkOrderType,
} from '@prisma/client';
import { FilesService } from 'src/shared/files/services/files.service';
import { SUCCESS_MESSAGES } from 'src/shared/common/messages';
import { PrismaService } from 'src/shared/prisma/prisma.service';
import {
  UniversalService,
  UniversalRepository,
  UniversalMetricsService,
  UniversalQueryService,
  UniversalPermissionService,
  createEntityConfig,
  ListagemFiltros,
} from 'src/shared/universal';
import { CompleteWorkOrderDto } from './dto/complete-work-order.dto';
import { RejectWorkOrderCompletionDto } from './dto/reject-work-order-completion.dto';
import { CreateWorkOrderDto } from './dto/create-work-order.dto';
import { CreateWorkOrderCommentDto } from './dto/create-work-order-comment.dto';
import { UpdateWorkOrderDto } from './dto/update-work-order.dto';
import { UpdateWorkOrderChecklistItemDto } from './dto/update-work-order-checklist-item.dto';
import { CreateWorkOrderCheckListDto } from './dto/create-work-order-checklist-item.dto';
import { MoveWorkOrderColumnDto } from './dto/move-work-order-column.dto';
import {
  WorkOrderActivityNotificationService,
  type WorkOrderLifecycleEventKind,
} from '../notifications/shared/work-order-activity-notification.service';
import {
  construirWorkOrderQueuesOnWorkOrderInclude,
  WorkOrderQueueUsersService,
} from './work-order-queue-users/work-order-queue-users.service';
import { formatAssetTypeLabel } from 'src/shared/common/utils/asset-type-label';
import { atribuirProximoNumeroSequencialWorkOrder } from './utils/work-order-sequential-number.util';
import { WorkOrderSlaService } from './services/work-order-sla.service';
import { GeneralPreventiveSlaService } from './services/general-preventive-sla.service';
import { WorkOrderCorrectiveSlaNotificationService } from './services/work-order-corrective-sla-notification.service';
import {
  desempacotarJanelaSla,
  empacotarJanelaSla,
  normalizarConfigSlaEmpresa,
  resolverConfigSlaDaOrdem,
  type CorrectiveSlaCompanyConfig,
  type CorrectiveSlaOrderSnapshot,
} from './utils/work-order-corrective-sla.util';
import {
  diaCivilParaDatePostgres,
  extrairDiaCivilDoPrazo,
} from './utils/work-order-due-date.util';
import { calcularSlaNegativoCorretiva } from './utils/work-order-negative-sla.util';
import { calcularSlaStatusGeralPreventiva } from './utils/general-preventive-sla.util';
import { WORK_ORDER_AUDIT_USER_INCLUDE } from './dto/work-order-audit.fields';
import { WorkOrderReportsService } from '../reports/work-order-reports.service';
import { mapListagemFiltrosToReportFiltros } from '../reports/utils/map-listagem-filtros-to-report-filtros.util';
import { extrairTaxasCumprimento } from '../reports/utils/work-order-compliance-summary.util';
import {
  construirClausulaOsVisivelParaUsuario,
  isOperationalMapQuery,
} from 'src/shared/regional-scope/regional-scope.helper';

const WORK_ORDER_OVERDUE_LIVE_SELECT = {
  id: true,
  type: true,
  status: true,
  completedAt: true,
  finalApprovalCompletedAt: true,
  dueDate: true,
  slaStatus: true,
  slaStartAt: true,
  slaPausedAt: true,
  slaResumedAt: true,
  slaConsumedSeconds: true,
  slaDeadlineAt: true,
  slaDeadlineHours: true,
  slaRemainingSeconds: true,
  slaStatusExtended: true,
  slaExceededAt: true,
  company: {
    select: {
      correctiveSlaDefaultSeconds: true,
      correctiveSlaWindowStart: true,
      correctiveSlaWindowEnd: true,
    },
  },
} satisfies Prisma.WorkOrderSelect;

type WorkOrderOverdueLiveRecord = Prisma.WorkOrderGetPayload<{
  select: typeof WORK_ORDER_OVERDUE_LIVE_SELECT;
}>;

@Injectable({ scope: Scope.REQUEST })
export class WorkOrdersService extends UniversalService<
  CreateWorkOrderDto,
  UpdateWorkOrderDto
> {
  private static readonly entityConfig = createEntityConfig('workOrder');
  private pendingCreateQueueIds: string[] | null = null;
  private pendingUpdateQueueIds: string[] | null = null;
  private pendingPreviousQueueIds: string[] | null = null;
  private pendingLifecycleEvent: WorkOrderLifecycleEventKind | null = null;
  private pendingLifecycleWorkOrderId: string | null = null;
  private cachedCompanySlaConfig: CorrectiveSlaCompanyConfig | null = null;
  /** TEMPORÁRIO: sem e-mail nas notificações de OS (WebSocket + push ativos). */
  private readonly omitirEmailNasNotificacoesOs = true;

  private construirDetalhesInclude(): Prisma.WorkOrderInclude {
    const companyId = this.obterCompanyId();
    return {
      column: {
        select: {
          id: true,
          name: true,
          color: true,
          regionalId: true,
        },
      },
      location: {
        include: {
          regional: {
            select: {
              id: true,
              cgr: true,
              city: true,
              color: true,
            },
          },
        },
      },
      workOrderQueues: construirWorkOrderQueuesOnWorkOrderInclude(
        companyId ?? undefined,
      ),
      checklistItems: {
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      },
      comments: {
        include: {
          author: {
            select: {
              id: true,
              name: true,
              role: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      },
      evidences: {
        where: { file: { deletedAt: null } },
        include: {
          file: {
            select: {
              id: true,
              originalName: true,
              url: true,
              mimeType: true,
              size: true,
              createdAt: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      },
      workOrderPauseHistories: {
        include: {
          pausedByUser: {
            select: {
              id: true,
              name: true,
              role: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      },
      planning: {
        select: {
          id: true,
          title: true,
          serviceType: true,
          equipmentType: true,
          date: true,
          km: true,
          observation: true,
        },
      },
      ...WORK_ORDER_AUDIT_USER_INCLUDE,
    };
  }

  constructor(
    repository: UniversalRepository<CreateWorkOrderDto, UpdateWorkOrderDto>,
    queryService: UniversalQueryService,
    permissionService: UniversalPermissionService,
    metricsService: UniversalMetricsService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(FilesService) private readonly filesService: FilesService,
    @Inject(WorkOrderActivityNotificationService)
    private readonly workOrderActivityNotificationService: WorkOrderActivityNotificationService,
    private readonly workOrderQueueUsersService: WorkOrderQueueUsersService,
    private readonly workOrderSlaService: WorkOrderSlaService,
    private readonly generalPreventiveSlaService: GeneralPreventiveSlaService,
    private readonly workOrderCorrectiveSlaNotificationService: WorkOrderCorrectiveSlaNotificationService,
    private readonly workOrderReportsService: WorkOrderReportsService,
    @Optional() @Inject(REQUEST) private readonly httpRequest: any,
  ) {
    const { model, casl } = WorkOrdersService.entityConfig;
    super(
      repository,
      queryService,
      permissionService,
      metricsService,
      httpRequest,
      model,
      casl,
    );

    this.setEntityConfig();
  }

  setEntityConfig() {
    const companyId = this.obterUsuarioLogado()?.companyId;

    this.entityConfig = {
      ...this.entityConfig,
      includes: {
        column: {
          select: {
            id: true,
            name: true,
            color: true,
            regionalId: true,
          },
        },
        location: {
          include: {
            regional: {
              select: {
                id: true,
                cgr: true,
                city: true,
                color: true,
              },
            },
          },
        },
        planning: {
          select: {
            id: true,
            title: true,
            serviceType: true,
            equipmentType: true,
            date: true,
            km: true,
            observation: true,
          },
        },
        ...WORK_ORDER_AUDIT_USER_INCLUDE,
      },
      where: {
        deletedAt: null,
        completedClearedAt: null,
        ...(companyId && { companyId }),
      },
      orderBy: { createdAt: 'desc' },
    };
  }

  protected getIncludeConfig(): any {
    const companyId = this.obterCompanyId();
    const base = this.entityConfig.includes ?? {};
    return {
      ...base,
      workOrderQueues: construirWorkOrderQueuesOnWorkOrderInclude(
        companyId ?? undefined,
      ),
      _count: {
        select: {
          checklistItems: true,
          comments: true,
          evidences: { where: { file: { deletedAt: null } } },
        },
      },
      checklistItems: {
        where: { isDone: true },
        select: { id: true },
      },
    };
  }

  /**
   * Where de leitura de OS: soft-delete + OS limpas do Kanban (completedClearedAt).
   * Não altera o Universal — o filtro extra é aplicado só neste serviço.
   */
  private construirWhereLeituraOs(
    baseWhere: Record<string, unknown> = {},
  ): Prisma.WorkOrderWhereInput {
    return this.queryService.construirWhereClauseParaRead(this.entityNameCasl, {
      ...baseWhere,
      completedClearedAt: null,
    });
  }

  private mesclarWhere(
    base: Prisma.WorkOrderWhereInput,
    extra: Prisma.WorkOrderWhereInput,
  ): Prisma.WorkOrderWhereInput {
    return { AND: [base, extra] };
  }

  private inicioDoDiaUtc(ymd: string): Date {
    return new Date(`${ymd}T00:00:00.000Z`);
  }

  private ymdHoje(): string {
    return new Date().toLocaleDateString('en-CA', {
      timeZone: 'America/Sao_Paulo',
    });
  }

  private somarDiasYmd(ymd: string, dias: number): string {
    const date = this.inicioDoDiaUtc(ymd);
    date.setUTCDate(date.getUTCDate() + dias);
    return date.toISOString().slice(0, 10);
  }

  private whereOverdue(): Prisma.WorkOrderWhereInput {
    const hoje = this.ymdHoje();
    const agora = new Date();
    return {
      status: { not: WorkOrderStatus.CANCELLED },
      OR: [
        {
          type: WorkOrderType.CORRECTIVE,
          OR: [
            {
              slaStatusExtended: {
                in: [
                  WorkOrderCorrectiveSlaStatus.BREACHED,
                  WorkOrderCorrectiveSlaStatus.COMPLETED_LATE,
                ],
              },
            },
            { slaExceededAt: { not: null } },
            {
              status: {
                notIn: [WorkOrderStatus.COMPLETED, WorkOrderStatus.CANCELLED],
              },
              slaDeadlineAt: { lt: agora },
            },
            {
              status: WorkOrderStatus.COMPLETED,
              slaDeadlineAt: { not: null },
              OR: [
                { completedAt: { not: null } },
                { finalApprovalCompletedAt: { not: null } },
              ],
            },
            {
              status: WorkOrderStatus.COMPLETED_UNDER_REVIEW,
              slaDeadlineAt: { not: null },
              OR: [
                { completedAt: { not: null } },
                { finalApprovalCompletedAt: { not: null } },
                { slaDeadlineAt: { lt: agora } },
              ],
            },
          ],
        },
        {
          type: { in: [WorkOrderType.PREVENTIVE, WorkOrderType.GENERAL] },
          OR: [
            { slaStatus: WorkOrderSlaStatus.OVERDUE },
            {
              dueDate: { lt: diaCivilParaDatePostgres(hoje) },
              OR: [
                {
                  status: {
                    notIn: [
                      WorkOrderStatus.COMPLETED,
                      WorkOrderStatus.CANCELLED,
                    ],
                  },
                },
                {
                  status: WorkOrderStatus.COMPLETED,
                  completedAt: { not: null },
                },
              ],
            },
          ],
        },
      ],
    };
  }

  private registroEstaAtrasadoAoVivo(
    registro: WorkOrderOverdueLiveRecord,
    companyConfig: CorrectiveSlaCompanyConfig,
    agora: Date,
  ): boolean {
    if (registro.status === WorkOrderStatus.CANCELLED) {
      return false;
    }

    if (registro.type === WorkOrderType.CORRECTIVE) {
      if (
        registro.slaStatusExtended === WorkOrderCorrectiveSlaStatus.BREACHED ||
        registro.slaStatusExtended ===
          WorkOrderCorrectiveSlaStatus.COMPLETED_LATE ||
        registro.slaExceededAt
      ) {
        return true;
      }

      const deadlineMs = registro.slaDeadlineAt?.getTime() ?? NaN;
      const concludedMs =
        (
          registro.finalApprovalCompletedAt ?? registro.completedAt
        )?.getTime() ?? NaN;

      if (
        !Number.isNaN(deadlineMs) &&
        !Number.isNaN(concludedMs) &&
        (registro.status === WorkOrderStatus.COMPLETED ||
          registro.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW ||
          Boolean(registro.completedAt || registro.finalApprovalCompletedAt))
      ) {
        return concludedMs > deadlineMs;
      }

      if (
        registro.status !== WorkOrderStatus.COMPLETED &&
        !Number.isNaN(deadlineMs) &&
        agora.getTime() > deadlineMs
      ) {
        return true;
      }

      const config = resolverConfigSlaDaOrdem(
        this.extrairSnapshotSlaDaOrdem(registro),
        companyConfig,
      );
      return calcularSlaNegativoCorretiva(
        {
          status: registro.status,
          slaStartAt: registro.slaStartAt,
          slaDeadlineAt: registro.slaDeadlineAt,
          slaPausedAt: registro.slaPausedAt,
          slaResumedAt: registro.slaResumedAt,
          slaConsumedSeconds: registro.slaConsumedSeconds,
          slaStatusExtended: registro.slaStatusExtended,
          completedAt: registro.completedAt,
          finalApprovalCompletedAt: registro.finalApprovalCompletedAt,
        },
        config,
        config.correctiveSlaDefaultSeconds,
        agora,
      ).isOverdue;
    }

    if (
      registro.type === WorkOrderType.PREVENTIVE ||
      registro.type === WorkOrderType.GENERAL
    ) {
      if (!registro.dueDate) {
        return false;
      }
      if (registro.slaStatus === WorkOrderSlaStatus.OVERDUE) {
        return true;
      }
      const statusParaCalculo =
        registro.status === WorkOrderStatus.COMPLETED ||
        (registro.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW &&
          Boolean(registro.completedAt))
          ? WorkOrderStatus.COMPLETED
          : registro.status;
      return (
        calcularSlaStatusGeralPreventiva(
          registro.dueDate,
          statusParaCalculo,
          agora,
          registro.completedAt,
        ) === WorkOrderSlaStatus.OVERDUE
      );
    }

    return false;
  }

  private async buscarIdsAtrasadosAoVivo(
    where: Prisma.WorkOrderWhereInput,
    agora: Date = new Date(),
  ): Promise<string[]> {
    const registros = await this.prisma.workOrder.findMany({
      where,
      select: WORK_ORDER_OVERDUE_LIVE_SELECT,
    });
    return registros
      .filter((registro) =>
        this.registroEstaAtrasadoAoVivo(
          registro,
          normalizarConfigSlaEmpresa(registro.company ?? undefined),
          agora,
        ),
      )
      .map((registro) => registro.id);
  }

  private filtrosSolicitamAtraso(filtros: ListagemFiltros): boolean {
    return filtros.status === 'overdue' || filtros.timeScope === 'overdue';
  }

  private whereDueToday(): Prisma.WorkOrderWhereInput {
    const hoje = this.ymdHoje();
    const amanha = this.somarDiasYmd(hoje, 1);
    return {
      status: {
        notIn: [WorkOrderStatus.COMPLETED, WorkOrderStatus.CANCELLED],
      },
      dueDate: {
        gte: this.inicioDoDiaUtc(hoje),
        lt: this.inicioDoDiaUtc(amanha),
      },
    };
  }

  private construirWhereListagemOs(
    filtros: ListagemFiltros,
    incluirAba: boolean,
  ): Prisma.WorkOrderWhereInput {
    const extras: Prisma.WorkOrderWhereInput[] = [];
    const search = filtros.search?.trim();
    if (search) {
      extras.push({
        OR: [
          { title: { contains: search, mode: 'insensitive' } },
          { description: { contains: search, mode: 'insensitive' } },
          { sequentialNumber: { contains: search, mode: 'insensitive' } },
          { location: { name: { contains: search, mode: 'insensitive' } } },
          { location: { code: { contains: search, mode: 'insensitive' } } },
          { location: { city: { contains: search, mode: 'insensitive' } } },
        ],
      });
    }
    if (filtros.priority && filtros.priority !== 'all') {
      extras.push({ priority: filtros.priority as WorkOrderPriority });
    }
    if (filtros.type && filtros.type !== 'all') {
      extras.push({ type: filtros.type as WorkOrderType });
    }
    if (filtros.regionalId && filtros.regionalId !== 'all') {
      extras.push({ location: { regionalId: filtros.regionalId } });
    }
    if (filtros.locationId && filtros.locationId !== 'all') {
      extras.push({ locationId: filtros.locationId });
    }
    if (filtros.status && filtros.status !== 'all') {
      if (filtros.status === 'overdue') {
        extras.push(this.whereOverdue());
      } else {
        extras.push({ status: filtros.status as WorkOrderStatus });
      }
    }
    if (filtros.timeScope === 'overdue') {
      extras.push(this.whereOverdue());
    } else if (filtros.timeScope === 'today') {
      extras.push(this.whereDueToday());
    } else if (filtros.timeScope === 'week') {
      const hoje = this.ymdHoje();
      extras.push({
        dueDate: {
          gte: this.inicioDoDiaUtc(hoje),
          lt: this.inicioDoDiaUtc(this.somarDiasYmd(hoje, 8)),
        },
      });
    }
    if (filtros.date) {
      const day = filtros.date;
      const next = this.somarDiasYmd(day, 1);
      extras.push({
        OR: [
          {
            dueDate: {
              gte: this.inicioDoDiaUtc(day),
              lt: this.inicioDoDiaUtc(next),
            },
          },
          {
            createdAt: {
              gte: this.inicioDoDiaUtc(day),
              lt: this.inicioDoDiaUtc(next),
            },
          },
        ],
      });
    }
    if (incluirAba && filtros.tab && filtros.tab !== 'all') {
      if (filtros.tab === 'pending') {
        extras.push({
          status: { in: [WorkOrderStatus.PENDING, WorkOrderStatus.ASSIGNED] },
        });
      } else if (filtros.tab === 'in_progress') {
        extras.push({ status: WorkOrderStatus.IN_PROGRESS });
      } else if (filtros.tab === 'under_review') {
        extras.push({ status: WorkOrderStatus.COMPLETED_UNDER_REVIEW });
      } else if (filtros.tab === 'completed') {
        extras.push({ status: WorkOrderStatus.COMPLETED });
      }
    }

    const base = this.construirWhereLeituraOs();
    if (extras.length === 0) return base;
    return { AND: [base, ...extras] };
  }

  private async preloadCompanySlaConfig(): Promise<void> {
    const companyId = this.obterCompanyId();
    if (companyId) {
      await this.obterConfigSlaEmpresa(companyId);
    }
  }

  async buscarPorId(id: string, include?: Prisma.WorkOrderInclude) {
    await this.preloadCompanySlaConfig();
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    const whereClause = this.construirWhereLeituraOs({ id });
    const includeConfig = include ?? this.construirDetalhesInclude();
    const entity = await this.repository.buscarPrimeiro(
      this.entityName,
      whereClause,
      includeConfig,
    );
    this.validarResultadoDaBusca(entity, this.entityName, 'id', id);
    const ordem = { data: this.transformData(entity) };
    const normalizada = this.normalizarDetalhesDaOrdem(ordem);
    return this.mapWorkOrderResponse(normalizada);
  }

  async buscarDetalhesPorId(id: string) {
    return this.buscarPorId(id, this.construirDetalhesInclude());
  }

  /**
   * Include enxuto para o mapa operacional: só o necessário para pinos/popup.
   * Evita queues, checklist, audit e contagens que incham o GET /work-orders/all.
   */
  private getMapaOperacionalInclude(): Prisma.WorkOrderInclude {
    return {
      column: {
        select: {
          id: true,
          name: true,
          color: true,
          regionalId: true,
        },
      },
      location: {
        select: {
          id: true,
          name: true,
          code: true,
          city: true,
          latitude: true,
          longitude: true,
          referenceKm: true,
          regionalId: true,
          regional: {
            select: {
              id: true,
              cgr: true,
              city: true,
              color: true,
            },
          },
        },
      },
    };
  }

  /**
   * Lista OS abertas/em andamento para o mapa.
   * Concluídas e canceladas não viram pino — não vale carregar o payload completo.
   */
  private async buscarTodosParaMapaOperacional() {
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    const whereClause = this.mesclarWhere(this.construirWhereLeituraOs(), {
      status: {
        notIn: [WorkOrderStatus.COMPLETED, WorkOrderStatus.CANCELLED],
      },
    });
    const entities = await this.repository.buscarMuitos(
      this.entityName,
      whereClause,
      { orderBy: this.getEntityConfig().orderBy ?? { createdAt: 'desc' } },
      this.getMapaOperacionalInclude(),
    );
    return this.transformData(entities);
  }

  async buscarTodos() {
    if (
      isOperationalMapQuery(
        this.httpRequest?.query as Record<string, unknown> | undefined,
      )
    ) {
      return this.buscarTodosParaMapaOperacional();
    }

    await this.preloadCompanySlaConfig();
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    const whereClause = this.construirWhereLeituraOs();
    const entities = await this.repository.buscarMuitos(
      this.entityName,
      whereClause,
      { orderBy: this.getEntityConfig().orderBy ?? { createdAt: 'desc' } },
      this.getIncludeConfig(),
    );
    return this.mapWorkOrderResponse(this.transformData(entities));
  }

  async buscarComPaginacao(
    page = 1,
    limit = 20,
    include?: any,
    filtros: ListagemFiltros = {},
  ) {
    await this.preloadCompanySlaConfig();
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    const safePage =
      Number.isFinite(Number(page)) && Number(page) > 0
        ? Math.floor(Number(page))
        : 1;
    const safeLimit =
      Number.isFinite(Number(limit)) && Number(limit) > 0
        ? Math.min(100, Math.floor(Number(limit)))
        : 10;
    let whereClause = this.construirWhereListagemOs(filtros, true);
    if (this.removeCompanyIdInWhereClause) {
      delete (whereClause as Record<string, unknown>).companyId;
    }
    if (this.filtrosSolicitamAtraso(filtros)) {
      const overdueIds = await this.buscarIdsAtrasadosAoVivo(whereClause);
      whereClause = this.mesclarWhere(whereClause, {
        id: { in: overdueIds },
      });
    }
    const includeConfig = include || this.getIncludeConfig();
    const skip = (safePage - 1) * safeLimit;
    const defaultOrderBy = this.getEntityConfig().orderBy ?? {
      createdAt: 'desc',
    };
    const [entities, total] = await Promise.all([
      this.repository.buscarMuitos(
        this.entityName,
        whereClause,
        {
          orderBy: defaultOrderBy,
          skip,
          take: safeLimit,
        },
        includeConfig,
      ),
      this.repository.contarTodos(this.entityName, whereClause),
    ]);
    const totalPages = Math.ceil(total / safeLimit) || 1;
    const transformedData = this.transformData(entities);
    return this.mapWorkOrderResponse({
      data: transformedData,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages,
        hasNextPage: safePage < totalPages,
        hasPreviousPage: safePage > 1,
      },
    });
  }

  async buscarResumoListagem(filtros: ListagemFiltros = {}) {
    await this.preloadCompanySlaConfig();
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    let baseWhere = this.construirWhereListagemOs(filtros, false);
    let overdueIds: string[] | null = null;
    if (this.filtrosSolicitamAtraso(filtros)) {
      overdueIds = await this.buscarIdsAtrasadosAoVivo(baseWhere);
      baseWhere = this.mesclarWhere(baseWhere, {
        id: { in: overdueIds },
      });
    }
    const reportFiltros = mapListagemFiltrosToReportFiltros(filtros);
    const dueTodayWhere = this.mesclarWhere(baseWhere, this.whereDueToday());

    const [
      total,
      pending,
      inProgress,
      underReview,
      completed,
      resolvedOverdueIds,
      dueToday,
      reportSummary,
    ] = await Promise.all([
      this.repository.contarTodos(this.entityName, baseWhere),
      this.repository.contarTodos(
        this.entityName,
        this.mesclarWhere(baseWhere, {
          status: { in: [WorkOrderStatus.PENDING, WorkOrderStatus.ASSIGNED] },
        }),
      ),
      this.repository.contarTodos(
        this.entityName,
        this.mesclarWhere(baseWhere, { status: WorkOrderStatus.IN_PROGRESS }),
      ),
      this.repository.contarTodos(
        this.entityName,
        this.mesclarWhere(baseWhere, {
          status: WorkOrderStatus.COMPLETED_UNDER_REVIEW,
        }),
      ),
      this.repository.contarTodos(
        this.entityName,
        this.mesclarWhere(baseWhere, { status: WorkOrderStatus.COMPLETED }),
      ),
      overdueIds ?? this.buscarIdsAtrasadosAoVivo(baseWhere),
      this.repository.contarTodos(this.entityName, dueTodayWhere),
      this.workOrderReportsService.obterResumo(reportFiltros),
    ]);
    const compliance = extrairTaxasCumprimento(reportSummary);
    const overdue = resolvedOverdueIds.length;

    const completionRate =
      total > 0 ? Math.round((completed / total) * 100) : 0;

    return {
      total,
      dueToday,
      pending,
      inProgress,
      underReview,
      overdue,
      completed,
      completionRate,
      compliance,
      tabs: {
        all: total,
        pending,
        in_progress: inProgress,
        under_review: underReview,
        completed,
      },
    };
  }

  /** Mesmo critério ao vivo do card "SLA atrasado" da listagem de OS. */
  async contarOsAtrasadasAoVivo(
    filtros: ListagemFiltros = {},
  ): Promise<number> {
    await this.preloadCompanySlaConfig();
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    const baseWhere = this.construirWhereListagemOs(filtros, false);
    const overdueIds = await this.buscarIdsAtrasadosAoVivo(baseWhere);
    return overdueIds.length;
  }

  async buscarPorCampo(field: string, value: any, include?: any) {
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    const whereClause = this.construirWhereLeituraOs({ [field]: value });
    const includeConfig = include || this.getIncludeConfig();
    const entity = await this.repository.buscarPrimeiro(
      this.entityName,
      whereClause,
      includeConfig,
    );
    return this.mapWorkOrderResponse({ data: this.transformData(entity) });
  }

  async buscarMuitosPorCampo(field: string, value: any, include?: any) {
    this.permissionService.validarAction(this.entityNameCasl, 'read');
    const whereClause = this.construirWhereLeituraOs({ [field]: value });
    const includeConfig = include || this.getIncludeConfig();
    const defaultOrderBy = this.getEntityConfig().orderBy ?? {
      createdAt: 'desc',
    };
    const entities = await this.repository.buscarMuitos(
      this.entityName,
      whereClause,
      { orderBy: defaultOrderBy },
      includeConfig,
    );
    return this.mapWorkOrderResponse({ data: this.transformData(entities) });
  }

  async criar(data: CreateWorkOrderDto, include?: any, role?: Roles) {
    const entity = await super.criar(data, include, role);
    return this.mapWorkOrderResponse(entity);
  }

  async atualizar(id: string, dto: UpdateWorkOrderDto, include?: any) {
    const entity = await super.atualizar(id, dto, include);
    return this.mapWorkOrderResponse(entity);
  }

  async buscarPorLocalidade(locationId: string) {
    await this.buscarLocalidadeValida(locationId);
    return this.buscarMuitosPorCampo('locationId', locationId);
  }

  async removerItemDoChecklist(id: string, itemId: string) {
    await this.buscarOrdemPorId(id);

    await this.prisma.$transaction(async (tx) => {
      const item = await tx.workOrderChecklistItem.findFirst({
        where: { id: itemId, workOrderId: id },
        select: { id: true },
      });

      if (!item) {
        throw new NotFoundException('Item de checklist não encontrado.');
      }

      await tx.workOrderChecklistItem.delete({
        where: { id: item.id },
      });

      await this.reordenarChecklist(id, tx);
    });

    return this.buscarDetalhesPorId(id);
  }

  private async validarFilasAssociadasParaIniciar(
    workOrderId: string,
  ): Promise<void> {
    const filasNaOs = await this.prisma.workOrderQueue.count({
      where: { workOrderId },
    });
    if (filasNaOs === 0) {
      throw new BadRequestException(
        'A ordem de serviço precisa estar associada a ao menos uma fila antes de entrar em andamento.',
      );
    }
  }

  /** Perfis que podem iniciar uma OS e concluir OS corretivas. */
  private static readonly ROLES_EXECUCAO: ReadonlySet<string> = new Set([
    Roles.FIELD_TEAM,
    Roles.ADMIN,
    Roles.SYSTEM_ADMIN,
  ]);

  private validarPerfilPodeIniciar(): void {
    const roleUser = this.obterUsuarioLogado()?.role;
    if (!roleUser || !WorkOrdersService.ROLES_EXECUCAO.has(roleUser)) {
      throw new BadRequestException(
        'Você não tem permissão para iniciar uma ordem de serviço. Apenas usuários Técnicos do Campo, Administradores ou Administradores do Sistema.',
      );
    }
  }

  private validarPerfilPodeConcluirCorretiva(): void {
    const roleUser = this.obterUsuarioLogado()?.role;
    if (!roleUser || !WorkOrdersService.ROLES_EXECUCAO.has(roleUser)) {
      throw new BadRequestException(
        'Apenas técnicos de campo, administradores ou administradores do sistema podem concluir OS corretivas.',
      );
    }
  }

  /** Técnico de Campo só inicia OS de fila da qual participa. */
  private async validarParticipacaoNaFilaParaIniciar(
    workOrderId: string,
    companyId: string | null | undefined,
  ): Promise<string[]> {
    const recipientIds =
      await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
        workOrderId,
        companyId ?? undefined,
      );
    if (recipientIds.length === 0) {
      throw new BadRequestException(
        'A ordem de serviço precisa ter ao menos uma fila com membros antes de iniciar.',
      );
    }
    const usuarioLogadoId = this.obterUsuarioLogadoId();
    if (!usuarioLogadoId) {
      throw new BadRequestException('Usuário não autenticado.');
    }
    if (
      this.obterUsuarioLogado()?.role === Roles.FIELD_TEAM &&
      !recipientIds.includes(usuarioLogadoId)
    ) {
      throw new BadRequestException(
        'Você só pode iniciar uma ordem de serviço associada a uma fila da qual participa.',
      );
    }
    return recipientIds;
  }

  /**
   * Regras de mudança de status aplicadas fora dos endpoints dedicados
   * (kanban e edição comum), para não contornar iniciar/concluir/aprovar.
   */
  private async validarTransicaoDeStatus(
    ordem: { id: string; companyId?: string | null; status: WorkOrderStatus },
    novoStatus: WorkOrderStatus,
  ): Promise<void> {
    if (novoStatus === ordem.status) return;

    if (ordem.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
      throw new BadRequestException(
        'OS em análise só pode ser aprovada ou reprovada. Arraste para Concluída para aprovar ou para uma coluna de execução para reprovar.',
      );
    }

    if (
      novoStatus === WorkOrderStatus.IN_PROGRESS &&
      (ordem.status === WorkOrderStatus.PENDING ||
        ordem.status === WorkOrderStatus.ASSIGNED)
    ) {
      this.validarPerfilPodeIniciar();
      await this.validarParticipacaoNaFilaParaIniciar(
        ordem.id,
        ordem.companyId ?? this.obterCompanyId(),
      );
    }

    if (novoStatus === WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
      this.validarPerfilPodeConcluirCorretiva();
    }
  }

  async iniciarTrabalho(id: string) {
    this.validarPerfilPodeIniciar();

    const ordem = await this.buscarOrdemPorId(id);
    await this.validarFilasAssociadasParaIniciar(ordem.id);
    const usuarioLogadoId = this.obterUsuarioLogadoId();
    const companyId =
      (ordem as { companyId?: string }).companyId ?? this.obterCompanyId();
    const recipientIds = await this.validarParticipacaoNaFilaParaIniciar(
      ordem.id,
      companyId,
    );

    if (ordem.status === WorkOrderStatus.CANCELLED) {
      throw new BadRequestException(
        'Não é possível iniciar uma ordem cancelada.',
      );
    }

    if (ordem.status === WorkOrderStatus.IN_PROGRESS) {
      return this.buscarDetalhesPorId(ordem.id);
    }

    if (
      ordem.status !== WorkOrderStatus.PENDING &&
      ordem.status !== WorkOrderStatus.ASSIGNED
    ) {
      throw new BadRequestException(
        'A OS só pode ser iniciada a partir dos status pendente/atribuída.',
      );
    }

    const agoraInicio = new Date();
    const updateData: Prisma.WorkOrderUpdateInput = {
      status: WorkOrderStatus.IN_PROGRESS,
      startedAt: ordem.startedAt ?? agoraInicio,
      completedAt: null,
      ...this.dadosAuditoriaAtualizacaoPrisma(usuarioLogadoId),
    };
    if (!ordem.startedBy && usuarioLogadoId) {
      updateData.startedByUser = { connect: { id: usuarioLogadoId } };
    }

    if (ordem.type === WorkOrderType.CORRECTIVE) {
      const estado = this.mapearEstadoSlaCorretiva(ordem);
      if (!estado.slaStartAt) {
        const config = await this.obterConfigSlaEmpresa(ordem.companyId);
        const init = this.workOrderSlaService.inicializarSlaNaCriacao(
          ordem.createdAt ?? agoraInicio,
          config,
        );
        Object.assign(updateData, init);
      } else {
        const config = await this.resolverConfigSlaDaOrdem(ordem);
        const snapshot = this.workOrderSlaService.calcularSnapshot(
          { ...estado, status: WorkOrderStatus.IN_PROGRESS },
          config,
          agoraInicio,
        );
        if (snapshot) {
          updateData.slaPausedAt = null;
          updateData.slaResumedAt = null;
          updateData.slaConsumedSeconds = snapshot.slaConsumedSeconds;
          if (snapshot.slaExceededAt) {
            updateData.slaExceededAt = snapshot.slaExceededAt;
          }
          if (snapshot.slaStatusExtended) {
            updateData.slaStatusExtended = snapshot.slaStatusExtended;
          }
          if (snapshot.slaDeadlineAt) {
            updateData.slaDeadlineAt = snapshot.slaDeadlineAt;
          }
          if (snapshot.slaRemainingSeconds != null) {
            updateData.slaRemainingSeconds = snapshot.slaRemainingSeconds;
          }
        }
        this.aplicarJanelaSlaEmpacotadaSeAusente(updateData, ordem, config);
      }
      this.aplicarSlaStatusNuloParaCorretiva(updateData);
    }

    await this.prisma.workOrder.update({
      where: { id: ordem.id },
      data: updateData,
    });

    await this.registrarComentarioAutomatico(
      ordem.id,
      'Trabalho iniciado na ordem de serviço.',
    );

    await this.notificarEventoCicloDeVida(ordem.id, 'started', recipientIds, {
      skipEmail: this.omitirEmailNasNotificacoesOs,
    });

    return this.buscarDetalhesPorId(ordem.id);
  }

  async concluirOrdem(id: string, dto: CompleteWorkOrderDto) {
    const ordem = await this.buscarOrdemPorId(id);

    if (ordem.status === WorkOrderStatus.COMPLETED) {
      throw new BadRequestException('A ordem de serviço já foi concluída.');
    }

    if (ordem.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
      throw new BadRequestException(
        'A ordem de serviço já foi enviada para análise.',
      );
    }

    const completedAt = new Date();

    if (ordem.type === WorkOrderType.CORRECTIVE) {
      this.validarPerfilPodeConcluirCorretiva();
      if (ordem.status !== WorkOrderStatus.IN_PROGRESS) {
        throw new BadRequestException(
          'A OS corretiva só pode ser concluída com status em andamento.',
        );
      }
      const colunaAnalise = await this.resolverColunaPorStatusDaOrdem(
        ordem.id,
        ordem.companyId,
        WorkOrderStatus.COMPLETED_UNDER_REVIEW,
        ordem.type,
      );
      await this.prisma.workOrder.update({
        where: { id: ordem.id },
        data: {
          status: WorkOrderStatus.COMPLETED_UNDER_REVIEW,
          completedAt,
          ...(colunaAnalise
            ? { column: { connect: { id: colunaAnalise.id } } }
            : {}),
          ...this.dadosAuditoriaAtualizacaoPrisma(this.obterUsuarioLogadoId()),
          ...this.dadosAtorCompletedByPrisma(this.obterUsuarioLogadoId()),
        },
      });
      const comentario = dto.resolutionNotes?.trim()
        ? `OS concluída pelo técnico e enviada para análise. ${dto.resolutionNotes.trim()}`
        : 'OS concluída pelo técnico e enviada para análise.';
      await this.registrarComentarioAutomatico(ordem.id, comentario);
      const companyId =
        (ordem as { companyId?: string }).companyId ?? this.obterCompanyId();
      const recipientIds = await this.resolverDestinatariosAdminC2c(
        companyId ?? '',
      );
      await this.notificarEventoCicloDeVida(
        ordem.id,
        'submitted_for_review',
        recipientIds,
        { skipEmail: this.omitirEmailNasNotificacoesOs },
      );
      return this.buscarDetalhesPorId(ordem.id);
    }

    await this.executarConclusaoDefinitiva(ordem, completedAt, dto);
    return this.buscarDetalhesPorId(ordem.id);
  }

  async aprovarConclusaoOrdem(id: string, dto?: CompleteWorkOrderDto) {
    this.validarPermissaoAprovacaoConclusao();
    const ordem = await this.buscarOrdemPorId(id);
    if (ordem.type !== WorkOrderType.CORRECTIVE) {
      throw new BadRequestException(
        'A aprovação de conclusão é exclusiva para OS corretivas.',
      );
    }
    if (ordem.status !== WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
      throw new BadRequestException(
        'A OS precisa estar em análise para ser aprovada.',
      );
    }
    const finalApprovalCompletedAt = new Date();
    await this.executarConclusaoDefinitiva(
      ordem,
      finalApprovalCompletedAt,
      dto,
      {
        finalApprovalCompletedAt,
        fromReview: true,
      },
    );
    return this.buscarDetalhesPorId(ordem.id);
  }

  /** Coluna escolhida ao reprovar: mesma empresa/regional e de execução. */
  private async validarColunaDeExecucaoParaReprovar(
    ordem: {
      companyId: string;
      locationId?: string | null;
      type: WorkOrderType;
    },
    columnId: string,
  ): Promise<{ id: string }> {
    const coluna = await this.prisma.workOrderColumn.findFirst({
      where: { id: columnId, deletedAt: null, companyId: ordem.companyId },
      select: { id: true, name: true, regionalId: true },
    });
    if (!coluna) {
      throw new NotFoundException('Coluna do Kanban não encontrada.');
    }
    if (coluna.regionalId) {
      const local = ordem.locationId
        ? await this.prisma.location.findFirst({
            where: { id: ordem.locationId },
            select: { regionalId: true },
          })
        : null;
      if (coluna.regionalId !== (local?.regionalId ?? null)) {
        throw new BadRequestException(
          'A coluna selecionada pertence a outra regional.',
        );
      }
    }
    if (
      this.obterStatusPorNomeDaColuna(coluna.name, ordem.type) !==
      WorkOrderStatus.IN_PROGRESS
    ) {
      throw new BadRequestException(
        'Ao reprovar, a OS deve voltar para uma coluna de execução.',
      );
    }
    return { id: coluna.id };
  }

  async reprovarConclusaoOrdem(id: string, dto: RejectWorkOrderCompletionDto) {
    this.validarPermissaoAprovacaoConclusao();
    const ordem = await this.buscarOrdemPorId(id);
    if (ordem.type !== WorkOrderType.CORRECTIVE) {
      throw new BadRequestException(
        'A reprovação de conclusão é exclusiva para OS corretivas.',
      );
    }
    if (ordem.status !== WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
      throw new BadRequestException(
        'A OS precisa estar em análise para ser reprovada.',
      );
    }
    const motivo = dto.reason.trim();
    const colunaAndamento = dto.columnId
      ? await this.validarColunaDeExecucaoParaReprovar(ordem, dto.columnId)
      : await this.resolverColunaPorStatusDaOrdem(
          ordem.id,
          ordem.companyId,
          WorkOrderStatus.IN_PROGRESS,
          ordem.type,
        );
    await this.prisma.workOrder.update({
      where: { id: ordem.id },
      data: {
        status: WorkOrderStatus.IN_PROGRESS,
        completedAt: null,
        finalApprovalCompletedAt: null,
        completedByUser: { disconnect: true },
        approvedByUser: { disconnect: true },
        ...(colunaAndamento
          ? { column: { connect: { id: colunaAndamento.id } } }
          : {}),
        ...this.dadosAuditoriaAtualizacaoPrisma(this.obterUsuarioLogadoId()),
      },
    });
    await this.registrarComentarioAutomatico(
      ordem.id,
      `OS reprovada durante análise. Motivo: ${motivo}`,
    );
    const companyId =
      (ordem as { companyId?: string }).companyId ?? this.obterCompanyId();
    const recipientIds =
      await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
        ordem.id,
        companyId ?? undefined,
      );
    await this.notificarEventoCicloDeVida(ordem.id, 'rejected', recipientIds, {
      skipEmail: this.omitirEmailNasNotificacoesOs,
      rejectionReason: motivo,
    });
    return this.buscarDetalhesPorId(ordem.id);
  }

  private validarPermissaoAprovacaoConclusao(): void {
    const roleUser = this.obterUsuarioLogado()?.role;
    if (
      roleUser !== Roles.ADMIN &&
      roleUser !== Roles.C2C &&
      roleUser !== Roles.SYSTEM_ADMIN
    ) {
      throw new BadRequestException(
        'Você não tem permissão para aprovar ou reprovar conclusões de OS.',
      );
    }
  }

  private async resolverDestinatariosAdminC2c(
    companyId: string,
  ): Promise<string[]> {
    if (!companyId) {
      return [];
    }
    const usuarios = await this.prisma.user.findMany({
      where: {
        companyId,
        status: 'ACTIVE',
        deletedAt: null,
        role: { in: [Roles.ADMIN, Roles.C2C] },
      },
      select: { id: true },
    });
    return usuarios.map((usuario) => usuario.id);
  }

  private resolverStatusConclusaoPorTipo(type: WorkOrderType): WorkOrderStatus {
    return type === WorkOrderType.CORRECTIVE
      ? WorkOrderStatus.COMPLETED_UNDER_REVIEW
      : WorkOrderStatus.COMPLETED;
  }

  private async executarConclusaoDefinitiva(
    ordem: {
      id: string;
      type: WorkOrderType;
      status: WorkOrderStatus;
      companyId: string;
      completedAt?: Date | null;
      slaStartAt?: Date | null;
      slaPausedAt?: Date | null;
      slaResumedAt?: Date | null;
      slaConsumedSeconds?: number | null;
      slaDeadlineAt?: Date | null;
      slaStatusExtended?: WorkOrderCorrectiveSlaStatus | null;
      slaExceededAt?: Date | null;
      finalApprovalCompletedAt?: Date | null;
    },
    agora: Date,
    dto?: CompleteWorkOrderDto,
    opcoes?: {
      finalApprovalCompletedAt?: Date;
      fromReview?: boolean;
    },
  ): Promise<void> {
    const finalApprovalCompletedAt =
      opcoes?.finalApprovalCompletedAt ??
      (ordem.type === WorkOrderType.CORRECTIVE ? agora : null);
    const colunaConclusao = await this.resolverColunaPorStatusDaOrdem(
      ordem.id,
      ordem.companyId,
      this.resolverStatusConclusaoPorTipo(ordem.type),
      ordem.type,
    );
    const updateData: Prisma.WorkOrderUpdateInput = {
      status: WorkOrderStatus.COMPLETED,
      completedAt: ordem.completedAt ?? agora,
      finalApprovalCompletedAt:
        ordem.type === WorkOrderType.CORRECTIVE
          ? finalApprovalCompletedAt
          : null,
      ...(colunaConclusao
        ? { column: { connect: { id: colunaConclusao.id } } }
        : {}),
      ...this.dadosAuditoriaAtualizacaoPrisma(this.obterUsuarioLogadoId()),
      ...(opcoes?.fromReview
        ? this.dadosAtorApprovedByPrisma(this.obterUsuarioLogadoId())
        : this.dadosAtorCompletedByPrisma(this.obterUsuarioLogadoId())),
    };
    if (ordem.type === WorkOrderType.CORRECTIVE) {
      const config = await this.resolverConfigSlaDaOrdem(ordem);
      const slaEndAt = finalApprovalCompletedAt ?? agora;
      const payload = this.workOrderSlaService.aoConcluir(
        {
          ...this.mapearEstadoSlaCorretiva(ordem),
          status: WorkOrderStatus.COMPLETED,
          completedAt: slaEndAt,
          finalApprovalCompletedAt: slaEndAt,
        },
        config,
        slaEndAt,
      );
      if (payload) {
        Object.assign(updateData, payload);
      }
    }
    await this.prisma.workOrder.update({
      where: { id: ordem.id },
      data: updateData,
    });
    let comentario = 'OS concluída.';
    if (opcoes?.fromReview) {
      comentario = 'OS aprovada e concluída definitivamente.';
    } else if (dto?.resolutionNotes?.trim()) {
      comentario = `OS concluída. ${dto.resolutionNotes.trim()}`;
    }
    await this.registrarComentarioAutomatico(ordem.id, comentario);
    await this.concluirPlanejamentoVinculadoAoFinalizarOs(ordem.id);
    const companyId = ordem.companyId ?? this.obterCompanyId();
    const recipientIds =
      await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
        ordem.id,
        companyId ?? undefined,
      );
    await this.notificarEventoCicloDeVida(
      ordem.id,
      opcoes?.fromReview ? 'approved' : 'completed',
      recipientIds,
      { skipEmail: this.omitirEmailNasNotificacoesOs },
    );
  }

  async moverParaColuna(id: string, dto: MoveWorkOrderColumnDto) {
    const companyId = this.obterCompanyId();
    const usuario = this.obterUsuarioLogado();
    const ordem = await this.prisma.workOrder.findFirst({
      where: {
        id,
        deletedAt: null,
        completedClearedAt: null,
        ...(companyId && { companyId }),
        ...(usuario?.role === Roles.FIELD_TEAM
          ? construirClausulaOsVisivelParaUsuario(usuario)
          : {}),
      },
      include: {
        location: {
          select: {
            regionalId: true,
          },
        },
        column: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    if (!ordem) {
      throw new NotFoundException('Ordem de serviço não encontrada.');
    }

    const columnId = dto.columnId ?? null;
    let nomeColunaDestino: string | null = null;
    if (columnId) {
      const coluna = await this.prisma.workOrderColumn.findFirst({
        where: {
          id: columnId,
          deletedAt: null,
          companyId: ordem.companyId,
        },
        select: {
          id: true,
          regionalId: true,
          name: true,
        },
      });

      if (!coluna) {
        throw new NotFoundException('Coluna do Kanban não encontrada.');
      }

      if (
        coluna.regionalId &&
        coluna.regionalId !== (ordem.location?.regionalId ?? null)
      ) {
        throw new BadRequestException(
          'A coluna selecionada pertence a outra regional.',
        );
      }

      nomeColunaDestino = coluna.name;
    }

    const novoStatus = this.obterStatusPorNomeDaColuna(
      nomeColunaDestino,
      ordem.type,
    );
    await this.validarTransicaoDeStatus(ordem, novoStatus);
    if (novoStatus === WorkOrderStatus.IN_PROGRESS) {
      await this.validarFilasAssociadasParaIniciar(ordem.id);
    }
    const agora = new Date();
    const updateColuna: Prisma.WorkOrderUncheckedUpdateInput = {
      columnId,
      status: novoStatus,
      startedAt:
        novoStatus === WorkOrderStatus.IN_PROGRESS &&
        (ordem.status === WorkOrderStatus.PENDING ||
          ordem.status === WorkOrderStatus.ASSIGNED) &&
        !ordem.startedAt
          ? agora
          : undefined,
      completedAt:
        novoStatus === WorkOrderStatus.COMPLETED ||
        novoStatus === WorkOrderStatus.COMPLETED_UNDER_REVIEW
          ? agora
          : ordem.status === WorkOrderStatus.COMPLETED ||
              ordem.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW
            ? null
            : undefined,
      ...this.dadosAuditoriaAtualizacaoUnchecked(this.obterUsuarioLogadoId()),
    };

    await this.prisma.workOrder.update({
      where: { id: ordem.id },
      data: updateColuna,
    });

    if (novoStatus === WorkOrderStatus.COMPLETED) {
      await this.concluirPlanejamentoVinculadoAoFinalizarOs(ordem.id);
    }

    if (novoStatus === WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
      await this.registrarComentarioAutomatico(
        ordem.id,
        'OS concluída pelo técnico e enviada para análise.',
      );
    }

    if (novoStatus !== ordem.status) {
      const companyId = ordem.companyId ?? this.obterCompanyId();
      if (novoStatus === WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
        const recipientIds = await this.resolverDestinatariosAdminC2c(
          companyId ?? '',
        );
        await this.notificarEventoCicloDeVida(
          ordem.id,
          'submitted_for_review',
          recipientIds,
          { skipEmail: this.omitirEmailNasNotificacoesOs },
        );
      } else {
        const recipientIds =
          await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
            ordem.id,
            companyId ?? undefined,
          );
        if (novoStatus === WorkOrderStatus.IN_PROGRESS) {
          await this.notificarEventoCicloDeVida(
            ordem.id,
            'started',
            recipientIds,
            {
              skipEmail: this.omitirEmailNasNotificacoesOs,
            },
          );
        } else if (novoStatus === WorkOrderStatus.COMPLETED) {
          await this.notificarEventoCicloDeVida(
            ordem.id,
            'completed',
            recipientIds,
            { skipEmail: this.omitirEmailNasNotificacoesOs },
          );
        }
      }
    }

    return this.buscarDetalhesPorId(ordem.id);
  }

  private obterStatusPorNomeDaColuna(
    nomeColuna: string | null,
    type?: WorkOrderType,
  ): WorkOrderStatus {
    if (!nomeColuna) {
      return WorkOrderStatus.PENDING;
    }

    const normalizado = nomeColuna
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();

    if (
      normalizado.includes('conclu') ||
      normalizado.includes('finaliz') ||
      normalizado.includes('encerr')
    ) {
      return this.resolverStatusConclusaoPorTipo(type ?? WorkOrderType.GENERAL);
    }

    if (
      normalizado.includes('andamento') ||
      normalizado.includes('execu') ||
      normalizado.includes('progresso') ||
      normalizado.includes('fazendo') ||
      normalizado.includes('equipe') ||
      normalizado.includes('campo') ||
      normalizado.includes('monitora')
    ) {
      return WorkOrderStatus.IN_PROGRESS;
    }

    if (normalizado.includes('atribu')) {
      return WorkOrderStatus.ASSIGNED;
    }

    if (normalizado.includes('pausa')) {
      return WorkOrderStatus.PAUSED;
    }

    if (normalizado.includes('cancel')) {
      return WorkOrderStatus.CANCELLED;
    }

    return WorkOrderStatus.PENDING;
  }

  async atualizarItemDoChecklist(
    id: string,
    itemId: string,
    dto: UpdateWorkOrderChecklistItemDto,
  ) {
    await this.buscarOrdemPorId(id);

    const item = await this.prisma.workOrderChecklistItem.findFirst({
      where: {
        id: itemId,
        workOrderId: id,
      },
    });

    if (!item) {
      throw new NotFoundException('Item de checklist não encontrado.');
    }

    if (dto.isDone === undefined && dto.label === undefined) {
      throw new BadRequestException(
        'Informe ao menos um campo para atualizar o item do checklist.',
      );
    }

    await this.prisma.workOrderChecklistItem.update({
      where: { id: item.id },
      data: {
        ...(dto.isDone !== undefined ? { isDone: dto.isDone } : {}),
        ...(dto.label !== undefined ? { label: dto.label.trim() } : {}),
      },
    });

    return this.buscarDetalhesPorId(id);
  }

  async criarItemDoChecklist(id: string, dto: CreateWorkOrderCheckListDto) {
    await this.buscarOrdemPorId(id);

    await this.prisma.$transaction(async (tx) => {
      const checklistItems = await tx.workOrderChecklistItem.findMany({
        where: { workOrderId: id },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        select: { id: true },
      });

      // Reorganiza antes de inserir para evitar buracos em cenários legados.
      await Promise.all(
        checklistItems.map((item, index) =>
          tx.workOrderChecklistItem.update({
            where: { id: item.id },
            data: { sortOrder: index + 1 },
          }),
        ),
      );

      await tx.workOrderChecklistItem.create({
        data: {
          workOrderId: id,
          label: dto.label,
          sortOrder: checklistItems.length + 1,
        },
      });
    });

    return this.buscarDetalhesPorId(id);
  }

  private async reordenarChecklist(
    workOrderId: string,
    tx: Prisma.TransactionClient,
  ) {
    const items = await tx.workOrderChecklistItem.findMany({
      where: { workOrderId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      select: { id: true },
    });

    await Promise.all(
      items.map((item, index) =>
        tx.workOrderChecklistItem.update({
          where: { id: item.id },
          data: { sortOrder: index + 1 },
        }),
      ),
    );
  }

  async criarComentario(id: string, dto: CreateWorkOrderCommentDto) {
    const ordem = await this.buscarOrdemPorId(id);
    const autorId = this.obterUsuarioLogadoId();

    if (!autorId) {
      throw new BadRequestException('Usuário autenticado não encontrado.');
    }

    await this.prisma.workOrderComment.create({
      data: {
        workOrderId: ordem.id,
        authorId: autorId,
        text: dto.text.trim(),
      },
    });

    await this.workOrderActivityNotificationService.notifyNewComment({
      workOrderId: ordem.id,
      workOrderTitle: (ordem as any).title ?? `OS ${ordem.id}`,
      actorUserId: autorId,
      companyId: (ordem as any).companyId ?? this.obterCompanyId() ?? undefined,
      assigneeUserIds:
        await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
          ordem.id,
          (ordem as { companyId?: string }).companyId ??
            this.obterCompanyId() ??
            undefined,
        ),
      skipEmail: this.omitirEmailNasNotificacoesOs,
    });

    return this.buscarDetalhesPorId(ordem.id);
  }

  async adicionarEvidencia(
    id: string,
    files: any[] | any,
    description?: string,
  ) {
    const ordem = await this.buscarOrdemPorId(id);
    const usuario = this.obterUsuarioLogado();
    const lista = (Array.isArray(files) ? files : files ? [files] : []).filter(
      (file) => Boolean(file && (file.buffer?.length || file.size)),
    );
    if (lista.length === 0) {
      throw new BadRequestException('Envie ao menos um arquivo.');
    }
    const descricao = description?.trim() || undefined;
    const nomes: string[] = [];

    for (const file of lista) {
      const arquivo = await this.filesService.uploadFile(
        file,
        FileType.DOCUMENT,
        usuario?.companyId,
        usuario?.id,
        descricao,
      );
      await this.prisma.workOrderEvidence.create({
        data: {
          workOrderId: ordem.id,
          fileId: arquivo.id,
          description: descricao,
        },
      });
      nomes.push(arquivo.originalName);
    }

    await this.registrarComentarioAutomatico(
      ordem.id,
      lista.length === 1
        ? `Evidência adicionada: ${nomes[0]}.`
        : `Evidências adicionadas (${lista.length}): ${nomes.join(', ')}.`,
    );

    return this.buscarDetalhesPorId(ordem.id);
  }

  private async buscarEvidenciaAtiva(workOrderId: string, evidenceId: string) {
    const evidencia = await this.prisma.workOrderEvidence.findFirst({
      where: {
        id: evidenceId,
        workOrderId,
        file: { deletedAt: null },
      },
      include: { file: { select: { id: true, originalName: true } } },
    });
    if (!evidencia) {
      throw new NotFoundException('Evidência não encontrada.');
    }
    return evidencia;
  }

  /** Troca o conteúdo do arquivo da evidência no MinIO; o antigo é apagado. */
  async substituirEvidencia(id: string, evidenceId: string, file: any) {
    if (!file || !(file.buffer?.length || file.size)) {
      throw new BadRequestException('Envie um arquivo.');
    }
    const ordem = await this.buscarOrdemPorId(id);
    const evidencia = await this.buscarEvidenciaAtiva(ordem.id, evidenceId);
    const usuario = this.obterUsuarioLogado();

    const novoArquivo = await this.filesService.replaceFile(
      evidencia.file.id,
      file,
      usuario?.id,
    );

    await this.registrarComentarioAutomatico(
      ordem.id,
      `Evidência substituída: ${evidencia.file.originalName} → ${novoArquivo.originalName}.`,
    );

    return this.buscarDetalhesPorId(ordem.id);
  }

  /** Exclusão lógica: marca o arquivo com deletedAt e ele some da OS. */
  async removerEvidencia(id: string, evidenceId: string) {
    const ordem = await this.buscarOrdemPorId(id);
    const evidencia = await this.buscarEvidenciaAtiva(ordem.id, evidenceId);

    await this.prisma.file.update({
      where: { id: evidencia.file.id },
      data: { deletedAt: new Date() },
    });

    await this.registrarComentarioAutomatico(
      ordem.id,
      `Evidência excluída: ${evidencia.file.originalName}.`,
    );

    return this.buscarDetalhesPorId(ordem.id);
  }

  protected async antesDeCriar(data: CreateWorkOrderDto): Promise<void> {
    this.removerAuditoriaDoPayloadCliente(data);
    const location = await this.buscarLocalidadeValida(data.locationId);
    await this.validarBloqueioPorOsAberta(
      data.locationId,
      data.type as 'CORRECTIVE' | 'PREVENTIVE',
      data.equipmentType,
    );

    const companyId = this.obterCompanyId();
    const queueIds = this.workOrderQueueUsersService.normalizarQueueIds(
      Object.prototype.hasOwnProperty.call(data as object, 'queueIds')
        ? data.queueIds
        : [],
    );
    if (companyId && queueIds.length > 0) {
      await this.workOrderQueueUsersService.validarFilasDaEmpresa(
        queueIds,
        companyId,
      );
    }
    this.pendingCreateQueueIds = queueIds;
    delete (data as any).queueIds;

    if (data.planningId) {
      await this.validarPlanejamentoDisponivel(
        data.planningId,
        undefined,
        data.type,
      );
    }

    if (queueIds.length > 0 && !data.status) {
      data.status = WorkOrderStatus.ASSIGNED;
    }

    if (!data.status) {
      data.status = WorkOrderStatus.PENDING;
    }

    if (!data.columnId) {
      const defaultColumn = await this.obterColunaInicial(
        this.obterCompanyId() ?? undefined,
        location.regionalId ?? null,
      );
      if (defaultColumn) {
        data.columnId = defaultColumn.id;
      }
    }

    const empresaId = data.companyId ?? companyId;

    if (data.type === WorkOrderType.CORRECTIVE) {
      this.removerCamposSlaLegadoCompletoDoPayload(data);
      const config = await this.obterConfigSlaEmpresa(empresaId!);
      const slaInit = this.workOrderSlaService.inicializarSlaNaCriacao(
        new Date(),
        config,
      );
      Object.assign(data, slaInit);
      this.aplicarSlaStatusNuloParaCorretiva(data);
    } else {
      this.removerCamposSlaCalculadoLegadoDoPayload(data);
      this.normalizarPrazoMarcadorNoPayload(data);
      if (this.ehOsGeralOuPreventiva(data.type)) {
        this.validarDueDateObrigatorioGeralPreventiva(
          this.resolverDueDateEfetivoNoPayload(data),
        );
        this.aplicarSlaStatusGeralPreventiva(
          data,
          data.status ?? WorkOrderStatus.PENDING,
        );
      }
    }

    if (!empresaId) {
      throw new BadRequestException(
        'Empresa não identificada para gerar o número sequencial da OS.',
      );
    }
    delete (data as { sequentialNumber?: unknown }).sequentialNumber;
    const proximoNumero = await this.prisma.$transaction((tx) =>
      atribuirProximoNumeroSequencialWorkOrder(tx, empresaId),
    );
    (
      data as CreateWorkOrderDto & { sequentialNumber: string }
    ).sequentialNumber = proximoNumero;

    this.aplicarAuditoriaCriacao(data);
  }

  private async validarBloqueioPorOsAberta(
    locationId: string,
    type: 'CORRECTIVE' | 'PREVENTIVE',
    equipmentType?: AssetType,
    excludeWorkOrderId?: string,
  ): Promise<void> {
    const tiposBloqueados = [
      WorkOrderType.CORRECTIVE,
      WorkOrderType.PREVENTIVE,
    ];

    if (!tiposBloqueados.includes(type)) {
      return;
    }

    const companyId = this.obterCompanyId();
    const osAberta = await this.prisma.workOrder.findFirst({
      where: {
        deletedAt: null,
        locationId,
        type,
        ...(equipmentType && { equipmentType }),
        status: {
          notIn: [WorkOrderStatus.COMPLETED, WorkOrderStatus.CANCELLED],
        },
        ...(companyId ? { companyId } : {}),
        ...(excludeWorkOrderId ? { id: { not: excludeWorkOrderId } } : {}),
      },
      select: {
        id: true,
      },
    });

    if (osAberta) {
      throw new BadRequestException(
        `Bloqueio: já existe uma OS ${
          type === WorkOrderType.CORRECTIVE ? 'corretiva' : 'preventiva'
        } em aberto para esta localidade para ${formatAssetTypeLabel(equipmentType ?? AssetType.OTHER)}. Conclua a OS atual deste equipamento na localidade antes de abrir outra.`,
      );
    }
  }

  protected async antesDeAtualizar(
    _id: string,
    data: UpdateWorkOrderDto,
  ): Promise<void> {
    this.removerAuditoriaDoPayloadCliente(data);
    delete (data as { sequentialNumber?: unknown }).sequentialNumber;
    this.pendingUpdateQueueIds = null;
    this.pendingPreviousQueueIds = null;
    const companyId = this.obterCompanyId();
    const ordemAtual = await this.repository.buscarPrimeiro('workOrder', {
      id: _id,
      deletedAt: null,
      completedClearedAt: null,
      ...(companyId && { companyId }),
    });

    if (!ordemAtual) {
      throw new NotFoundException('Ordem de serviço não encontrada.');
    }

    if (data.locationId) {
      await this.buscarLocalidadeValida(data.locationId);
    }

    const mudouLocalidade =
      data.locationId !== undefined &&
      data.locationId !== ordemAtual.locationId;
    const mudouEquipamento = Object.prototype.hasOwnProperty.call(
      data as object,
      'equipmentType',
    );
    const equipmentTypePayload = mudouEquipamento
      ? ((data as { equipmentType?: AssetType | null }).equipmentType ?? null)
      : undefined;
    const mudouValorEquipamento =
      mudouEquipamento &&
      equipmentTypePayload !== (ordemAtual.equipmentType ?? null);
    const mudouTipo = data.type !== undefined && data.type !== ordemAtual.type;

    if (mudouLocalidade || mudouValorEquipamento || mudouTipo) {
      const locationIdEfetivo =
        data.locationId !== undefined ? data.locationId : ordemAtual.locationId;
      const tipoEfetivo = data.type !== undefined ? data.type : ordemAtual.type;
      const equipmentEfetivo = mudouEquipamento
        ? (equipmentTypePayload ?? undefined)
        : (ordemAtual.equipmentType ?? undefined);
      await this.validarBloqueioPorOsAberta(
        locationIdEfetivo,
        tipoEfetivo as 'CORRECTIVE' | 'PREVENTIVE',
        equipmentEfetivo,
        _id,
      );
    }

    if (Object.prototype.hasOwnProperty.call(data as object, 'planningId')) {
      if (data.planningId) {
        await this.validarPlanejamentoDisponivel(
          data.planningId,
          _id,
          data.type,
        );
      }
    }

    const companyIdUpdate = this.obterCompanyId();

    if (Object.prototype.hasOwnProperty.call(data as object, 'queueIds')) {
      this.pendingPreviousQueueIds =
        await this.workOrderQueueUsersService.resolveQueueIdsFromWorkOrderId(
          _id,
        );

      const queueIds = this.workOrderQueueUsersService.normalizarQueueIds(
        (data as CreateWorkOrderDto).queueIds,
      );
      if (companyIdUpdate && queueIds.length > 0) {
        await this.workOrderQueueUsersService.validarFilasDaEmpresa(
          queueIds,
          companyIdUpdate,
        );
      }
      this.pendingUpdateQueueIds = queueIds;
      delete (data as any).queueIds;

      if (!data.status) {
        if (
          ordemAtual.status === WorkOrderStatus.PENDING &&
          queueIds.length > 0
        ) {
          data.status = WorkOrderStatus.ASSIGNED;
        } else if (
          ordemAtual.status === WorkOrderStatus.ASSIGNED &&
          queueIds.length === 0
        ) {
          data.status = WorkOrderStatus.PENDING;
        }
      }
    }

    if (data.status !== undefined && data.status !== ordemAtual.status) {
      if (data.status === WorkOrderStatus.PAUSED) {
        this.pendingLifecycleEvent = 'paused';
        this.pendingLifecycleWorkOrderId = _id;
      } else if (
        data.status === WorkOrderStatus.IN_PROGRESS &&
        ordemAtual.status === WorkOrderStatus.PAUSED
      ) {
        this.pendingLifecycleEvent = 'resumed';
        this.pendingLifecycleWorkOrderId = _id;
      } else if (data.status === WorkOrderStatus.IN_PROGRESS) {
        this.pendingLifecycleEvent = 'started';
        this.pendingLifecycleWorkOrderId = _id;
      } else if (data.status === WorkOrderStatus.COMPLETED) {
        this.pendingLifecycleEvent = 'completed';
        this.pendingLifecycleWorkOrderId = _id;
      } else if (data.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
        this.pendingLifecycleEvent = 'submitted_for_review';
        this.pendingLifecycleWorkOrderId = _id;
      }
    }

    const tipoEfetivoPatch =
      data.type !== undefined ? data.type : ordemAtual.type;

    if (
      data.status === WorkOrderStatus.COMPLETED &&
      tipoEfetivoPatch === WorkOrderType.CORRECTIVE
    ) {
      throw new BadRequestException(
        'OS corretivas não podem ser concluídas diretamente. Use a aprovação de conclusão.',
      );
    }

    if (
      ordemAtual.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW &&
      data.status !== undefined &&
      data.status !== WorkOrderStatus.COMPLETED_UNDER_REVIEW
    ) {
      throw new BadRequestException(
        'OS em análise só pode ser aprovada ou reprovada. Arraste para Concluída para aprovar ou para uma coluna de execução para reprovar.',
      );
    }

    if (data.status !== undefined) {
      await this.validarTransicaoDeStatus(
        ordemAtual as {
          id: string;
          companyId?: string | null;
          status: WorkOrderStatus;
        },
        data.status,
      );
    }

    if (data.status === WorkOrderStatus.COMPLETED) {
      const completedAt = new Date();
      (data as any).completedAt = completedAt;
      const tipoAoConcluir =
        data.type !== undefined ? data.type : ordemAtual.type;
      if (tipoAoConcluir === WorkOrderType.CORRECTIVE) {
        const config = await this.resolverConfigSlaDaOrdem(ordemAtual);
        const payload = this.workOrderSlaService.aoConcluir(
          {
            ...this.mapearEstadoSlaCorretiva(ordemAtual),
            status: WorkOrderStatus.COMPLETED,
            completedAt,
          },
          config,
          completedAt,
        );
        if (payload) {
          Object.assign(data as object, payload);
        }
      } else {
        this.removerCamposSlaCalculadoLegadoDoPayload(data);
        this.normalizarPrazoMarcadorNoPayload(data);
        if (this.ehOsGeralOuPreventiva(tipoAoConcluir)) {
          const dueDateEfetivo = this.resolverDueDateEfetivoNoPayload(
            data,
            ordemAtual,
          );
          this.aplicarSlaStatusGeralPreventiva(
            data,
            WorkOrderStatus.COMPLETED,
            dueDateEfetivo,
            (data as { completedAt?: Date }).completedAt ?? completedAt,
          );
        }
      }
      this.aplicarAuditoriaAtualizacao(data);
      return;
    }

    if (data.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW) {
      if (tipoEfetivoPatch !== WorkOrderType.CORRECTIVE) {
        throw new BadRequestException(
          'O status em análise é exclusivo para OS corretivas.',
        );
      }
      const completedAt = new Date();
      (data as { completedAt?: Date }).completedAt = completedAt;
      (data as { finalApprovalCompletedAt?: null }).finalApprovalCompletedAt =
        null;
      this.aplicarAuditoriaAtualizacao(data);
      return;
    }

    if (
      data.status === WorkOrderStatus.IN_PROGRESS &&
      (ordemAtual.status === WorkOrderStatus.PENDING ||
        ordemAtual.status === WorkOrderStatus.ASSIGNED) &&
      !ordemAtual.startedAt
    ) {
      (data as any).startedAt = new Date();
    }

    if (
      data.status &&
      (ordemAtual.status === WorkOrderStatus.COMPLETED ||
        ordemAtual.status === WorkOrderStatus.COMPLETED_UNDER_REVIEW)
    ) {
      (data as any).completedAt = null;
      (data as any).finalApprovalCompletedAt = null;
    }

    const tipoEfetivoAtualizacao =
      data.type !== undefined ? data.type : ordemAtual.type;

    if (tipoEfetivoAtualizacao === WorkOrderType.CORRECTIVE) {
      this.removerCamposSlaLegadoCompletoDoPayload(data);
    } else {
      this.removerCamposSlaCalculadoLegadoDoPayload(data);
      this.normalizarPrazoMarcadorNoPayload(data);
      if (this.ehOsGeralOuPreventiva(tipoEfetivoAtualizacao)) {
        const dueDateEfetivo = this.resolverDueDateEfetivoNoPayload(
          data,
          ordemAtual,
        );
        this.validarDueDateObrigatorioGeralPreventiva(dueDateEfetivo);
        const statusEfetivo =
          data.status !== undefined ? data.status : ordemAtual.status;
        this.aplicarSlaStatusGeralPreventiva(
          data,
          statusEfetivo,
          dueDateEfetivo,
          ordemAtual.completedAt,
        );
      }
    }

    this.aplicarAuditoriaAtualizacao(data);
  }

  protected async depoisDeAtualizar(
    id: string,
    _data: UpdateWorkOrderDto,
  ): Promise<void> {
    await this.concluirPlanejamentoVinculadoAoFinalizarOs(id);

    if (this.pendingUpdateQueueIds !== null) {
      await this.sincronizarFilas(id, this.pendingUpdateQueueIds);
      await this.notificarMudancasFilasNaOs(
        id,
        this.pendingPreviousQueueIds ?? [],
        this.pendingUpdateQueueIds,
        { skipEmail: this.omitirEmailNasNotificacoesOs },
      );
      this.pendingPreviousQueueIds = null;
      this.pendingUpdateQueueIds = null;
    }

    if (this.pendingLifecycleEvent && this.pendingLifecycleWorkOrderId) {
      const companyId = this.obterCompanyId();
      const recipientIds =
        this.pendingLifecycleEvent === 'submitted_for_review'
          ? await this.resolverDestinatariosAdminC2c(companyId ?? '')
          : await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
              this.pendingLifecycleWorkOrderId,
              companyId ?? undefined,
            );
      await this.notificarEventoCicloDeVida(
        this.pendingLifecycleWorkOrderId,
        this.pendingLifecycleEvent,
        recipientIds,
        { skipEmail: this.omitirEmailNasNotificacoesOs },
      );
      this.pendingLifecycleEvent = null;
      this.pendingLifecycleWorkOrderId = null;
    }
  }

  protected async depoisDeCriar(data: {
    id: string;
    type: WorkOrderType;
  }): Promise<void> {
    try {
      const queueIds = this.pendingCreateQueueIds ?? [];
      await this.sincronizarFilas(data.id, queueIds);
      // await this.criarChecklistPadrao(data.id, data.type);
      await this.registrarComentarioAutomatico(data.id, 'OS criada.');

      const ordemCriada = await this.prisma.workOrder.findUnique({
        where: { id: data.id },
        select: { title: true, companyId: true },
      });
      const workOrderTitle = ordemCriada?.title?.trim() || `OS ${data.id}`;
      const companyId =
        ordemCriada?.companyId ?? this.obterCompanyId() ?? undefined;
      const actorUserId = this.obterUsuarioLogadoId() ?? 'system';

      if (companyId) {
        await this.workOrderActivityNotificationService.notifyOnCreate({
          workOrderId: data.id,
          workOrderTitle,
          actorUserId,
          companyId,
        });
      }

      if (queueIds.length > 0) {
        const filas = await this.prisma.queue.findMany({
          where: { id: { in: queueIds } },
          select: { title: true },
        });
        const titulos = filas
          .map((fila) => fila.title)
          .filter(Boolean)
          .join(', ');
        await this.registrarComentarioAutomatico(
          data.id,
          `OS associada às filas: ${titulos}.`,
        );
        await this.notificarMudancasFilasNaOs(data.id, [], queueIds, {
          skipEmail: this.omitirEmailNasNotificacoesOs,
        });
      }

      this.pendingCreateQueueIds = null;
    } catch (error) {
      console.error(
        '[WorkOrdersService] depoisDeCriar falhou',
        JSON.stringify({
          workOrderId: data.id,
          workOrderType: data.type,
          queueIds: this.pendingCreateQueueIds,
        }),
        error,
      );

      const errorMessage =
        error instanceof Error ? error.message : String(error);
      throw new InternalServerErrorException(
        `Falha ao inicializar checklist/comentários da ordem de serviço: ${errorMessage}`,
      );
    }
  }

  private async buscarOrdemPorId(id: string) {
    const companyId = this.obterCompanyId();
    const usuario = this.obterUsuarioLogado();
    const whereClause: Prisma.WorkOrderWhereInput = {
      id,
      deletedAt: null,
      completedClearedAt: null,
      ...(companyId && { companyId }),
      ...(usuario?.role === Roles.FIELD_TEAM
        ? construirClausulaOsVisivelParaUsuario(usuario)
        : {}),
    };

    const ordem = await this.prisma.workOrder.findFirst({
      where: whereClause,
      include: {
        workOrderQueues: construirWorkOrderQueuesOnWorkOrderInclude(
          companyId ?? undefined,
        ),
      },
    });

    if (!ordem) {
      throw new NotFoundException('Ordem de serviço não encontrada.');
    }

    return ordem;
  }

  private async buscarLocalidadeValida(locationId: string) {
    const companyId = this.obterCompanyId();
    const location = await this.repository.buscarPrimeiro('location', {
      id: locationId,
      deletedAt: null,
      ...(companyId && { companyId }),
    });

    if (!location) {
      throw new NotFoundException('Localidade não encontrada.');
    }

    return location;
  }

  private async obterColunaInicial(
    companyId?: string,
    regionalId?: string | null,
  ) {
    if (!companyId) {
      return null;
    }

    return this.prisma.workOrderColumn.findFirst({
      where: {
        companyId,
        deletedAt: null,
        OR: [{ regionalId: null }, ...(regionalId ? [{ regionalId }] : [])],
      },
      orderBy: [{ regionalId: 'desc' }, { createdAt: 'asc' }],
      select: { id: true },
    });
  }

  /**
   * Localiza a coluna do Kanban cujo nome mapeia para `statusDestino`
   * (ex.: "Pausada" → PAUSED), respeitando o escopo de empresa/regional.
   * Prioriza colunas da própria regional sobre as gerais.
   */
  async obterColunaPorStatusDestino(
    companyId: string | undefined | null,
    regionalId: string | null,
    statusDestino: WorkOrderStatus,
    type?: WorkOrderType,
  ): Promise<{ id: string } | null> {
    if (!companyId) {
      return null;
    }

    const colunas = await this.prisma.workOrderColumn.findMany({
      where: {
        companyId,
        deletedAt: null,
        OR: [{ regionalId: null }, ...(regionalId ? [{ regionalId }] : [])],
      },
      orderBy: [{ regionalId: 'desc' }, { createdAt: 'asc' }],
      select: { id: true, name: true },
    });

    const coluna = colunas.find(
      (item) =>
        this.obterStatusPorNomeDaColuna(item.name, type) === statusDestino,
    );

    return coluna ? { id: coluna.id } : null;
  }

  private async resolverColunaPorStatusDaOrdem(
    workOrderId: string,
    companyId: string | undefined | null,
    statusDestino: WorkOrderStatus,
    type: WorkOrderType,
  ): Promise<{ id: string } | null> {
    const ordem = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, deletedAt: null },
      select: { location: { select: { regionalId: true } } },
    });

    return this.obterColunaPorStatusDestino(
      companyId,
      ordem?.location?.regionalId ?? null,
      statusDestino,
      type,
    );
  }

  private async validarPlanejamentoDisponivel(
    planningId: string,
    workOrderIdPermitida?: string,
    workOrderType?: WorkOrderType,
  ) {
    const companyId = this.obterCompanyId();
    const planning = await this.prisma.planning.findFirst({
      where: {
        id: planningId,
        deletedAt: null,
        ...(companyId && { companyId }),
      },
      include: {
        workOrder: {
          select: { id: true },
        },
      },
    });

    if (!planning) {
      throw new NotFoundException('Planejamento não encontrado.');
    }

    if (planning.workOrder && planning.workOrder.id !== workOrderIdPermitida) {
      throw new BadRequestException(
        'Este planejamento já está associado a outra OS.',
      );
    }

    if (workOrderType && planning.serviceType !== workOrderType) {
      throw new BadRequestException(
        'O tipo da OS deve ser igual ao tipo do planejamento associado.',
      );
    }
  }

  private async sincronizarFilas(workOrderId: string, queueIds: string[]) {
    await this.prisma.workOrderQueue.deleteMany({
      where: { workOrderId },
    });

    if (queueIds.length > 0) {
      await this.prisma.workOrderQueue.createMany({
        data: queueIds.map((queueId) => ({
          workOrderId,
          queueId,
        })),
      });
    }
  }

  private async notificarMudancasFilasNaOs(
    workOrderId: string,
    previousQueueIds: string[],
    nextQueueIds: string[],
    opcoes?: { skipEmail?: boolean },
  ): Promise<void> {
    const { added, removed } = this.workOrderQueueUsersService.diffQueueIds(
      previousQueueIds,
      nextQueueIds,
    );
    if (added.length === 0 && removed.length === 0) {
      return;
    }

    const ordem = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, deletedAt: null },
      select: { title: true, companyId: true },
    });
    if (!ordem) return;

    const workOrderTitle = ordem.title?.trim() || `OS ${workOrderId}`;
    const companyId = ordem.companyId ?? this.obterCompanyId() ?? undefined;
    const actorUserId = this.obterUsuarioLogadoId() ?? 'system';

    const queueIds = [...added, ...removed];
    const filas = await this.prisma.queue.findMany({
      where: { id: { in: queueIds } },
      select: { id: true, title: true },
    });
    const tituloPorId = new Map(filas.map((fila) => [fila.id, fila.title]));

    for (const queueId of added) {
      const usuarios =
        await this.workOrderQueueUsersService.resolveUsersFromQueueIds(
          [queueId],
          companyId,
        );
      const queueTitle = tituloPorId.get(queueId) ?? 'Fila';
      for (const user of usuarios) {
        if (user.id === actorUserId) continue;
        await this.workOrderActivityNotificationService.notifyAssignmentViaQueue(
          {
            workOrderId,
            workOrderTitle,
            queueTitle,
            actorUserId,
            companyId,
            assignedUserId: user.id,
            skipEmail: opcoes?.skipEmail,
          },
        );
      }
    }

    for (const queueId of removed) {
      const usuarios =
        await this.workOrderQueueUsersService.resolveUsersFromQueueIds(
          [queueId],
          companyId,
        );
      const queueTitle = tituloPorId.get(queueId) ?? 'Fila';
      for (const user of usuarios) {
        if (user.id === actorUserId) continue;
        await this.workOrderActivityNotificationService.notifyUnassignmentViaQueue(
          {
            workOrderId,
            workOrderTitle,
            queueTitle,
            actorUserId,
            companyId,
            removedUserId: user.id,
            skipEmail: opcoes?.skipEmail,
          },
        );
      }
    }
  }

  private async notificarEventoCicloDeVida(
    workOrderId: string,
    kind: WorkOrderLifecycleEventKind,
    recipientUserIds: string[],
    opcoes?: { skipEmail?: boolean; rejectionReason?: string },
  ): Promise<void> {
    const ordem = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, deletedAt: null },
      select: { title: true, companyId: true },
    });
    if (!ordem) return;

    const actorUserId = this.obterUsuarioLogadoId() ?? 'system';
    await this.workOrderActivityNotificationService.notifyAssigneesAboutEvent({
      workOrderId,
      workOrderTitle: ordem.title?.trim() || `OS ${workOrderId}`,
      actorUserId,
      companyId: ordem.companyId ?? this.obterCompanyId() ?? undefined,
      recipientUserIds,
      kind,
      skipEmail: opcoes?.skipEmail,
      rejectionReason: opcoes?.rejectionReason,
    });
  }

  protected async antesDeDesativar(id: string): Promise<void> {
    const ordem = await this.buscarOrdemPorId(id);

    if (
      ordem.status === WorkOrderStatus.IN_PROGRESS ||
      ordem.status === WorkOrderStatus.PAUSED
    ) {
      throw new BadRequestException(
        'Não é possível excluir uma ordem de serviço com trabalho em andamento ou pausado.',
      );
    }
  }

  /**
   * Remove OS concluída da exibição (Kanban "Limpar concluídas") via completedClearedAt.
   * Não usa soft-delete (deletedAt).
   */
  async limparOrdemConcluida(id: string) {
    this.permissionService.validarAction(this.entityNameCasl, 'delete');
    const companyId = this.obterCompanyId();
    const ordem = await this.prisma.workOrder.findFirst({
      where: {
        id,
        deletedAt: null,
        ...(companyId && { companyId }),
      },
      select: {
        id: true,
        status: true,
        completedClearedAt: true,
        companyId: true,
      },
    });
    if (!ordem) {
      throw new NotFoundException('Ordem de serviço não encontrada.');
    }
    if (ordem.status !== WorkOrderStatus.COMPLETED) {
      throw new BadRequestException(
        'Somente ordens de serviço concluídas podem ser limpas do Kanban.',
      );
    }
    if (ordem.completedClearedAt) {
      return { message: SUCCESS_MESSAGES.CRUD.UPDATED };
    }
    await this.prisma.workOrder.update({
      where: { id },
      data: { completedClearedAt: new Date() },
    });
    const recipientIds =
      await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
        id,
        companyId ?? ordem.companyId ?? undefined,
      );
    await this.notificarEventoCicloDeVida(id, 'deleted', recipientIds, {
      skipEmail: this.omitirEmailNasNotificacoesOs,
    });
    return { message: SUCCESS_MESSAGES.CRUD.DELETED };
  }

  protected async depoisDeDesativar(id: string): Promise<void> {
    const ordem = await this.prisma.workOrder.findFirst({
      where: { id },
      select: { companyId: true },
    });

    const companyId = this.obterCompanyId() ?? ordem?.companyId;
    const recipientIds =
      await this.workOrderQueueUsersService.resolveUserIdsFromWorkOrderId(
        id,
        companyId ?? undefined,
      );
    await this.notificarEventoCicloDeVida(id, 'deleted', recipientIds, {
      skipEmail: this.omitirEmailNasNotificacoesOs,
    });
  }

  private mapWorkOrderResponse<T>(resposta: T): T {
    if (!resposta || typeof resposta !== 'object') {
      return resposta;
    }

    const respostaObj = resposta as Record<string, unknown>;
    if ('data' in respostaObj) {
      const dados = respostaObj.data;
      if (Array.isArray(dados)) {
        return {
          ...respostaObj,
          data: dados.map((item) => this.mapWorkOrderEntity(item)),
        } as T;
      }
      if (dados && typeof dados === 'object') {
        return {
          ...respostaObj,
          data: this.mapWorkOrderEntity(dados),
        } as T;
      }
    }

    if (Array.isArray(resposta)) {
      return resposta.map((item) =>
        this.mapWorkOrderEntity(item),
      ) as unknown as T;
    }

    return this.mapWorkOrderEntity(resposta) as T;
  }

  private mapWorkOrderEntity(entity: unknown): unknown {
    if (!entity || typeof entity !== 'object') {
      return entity;
    }

    const record = entity as Record<string, unknown>;
    if (typeof record.id !== 'string') {
      return entity;
    }

    const workOrderQueues = (record.workOrderQueues ?? []) as Parameters<
      WorkOrderQueueUsersService['mapQueuesToResponse']
    >[0];
    const queues =
      this.workOrderQueueUsersService.mapQueuesToResponse(workOrderQueues);
    const users =
      this.workOrderQueueUsersService.mapAssigneesFromQueues(queues);
    const assignees =
      this.workOrderQueueUsersService.mapAssigneesPrismaShape(users);

    const {
      workOrderQueues: _removed,
      _count: countBag,
      ...rest
    } = record as Record<string, unknown> & {
      _count?: {
        checklistItems?: number;
        comments?: number;
        evidences?: number;
      };
    };
    const checklistItems = Array.isArray(rest.checklistItems)
      ? (rest.checklistItems as Array<Record<string, unknown>>)
      : [];
    const hasChecklistDetails = checklistItems.some(
      (item) => 'isDone' in item || 'label' in item,
    );
    const subtasksDone = hasChecklistDetails
      ? checklistItems.filter((item) => item.isDone === true).length
      : checklistItems.length;
    const subtasksTotal = countBag?.checklistItems ?? checklistItems.length;
    if (!hasChecklistDetails) {
      delete rest.checklistItems;
    }
    let mapped: Record<string, unknown> = {
      ...rest,
      queues,
      assignees,
      listExtras: {
        subtasksTotal,
        subtasksDone,
        commentsCount: countBag?.comments ?? 0,
        attachmentsCount: countBag?.evidences ?? 0,
      },
    };

    if (
      mapped.type === WorkOrderType.CORRECTIVE &&
      this.cachedCompanySlaConfig
    ) {
      mapped = this.enriquecerRegistroComSlaCorretiva(
        mapped,
        this.cachedCompanySlaConfig,
      );
    }

    if (this.ehOsGeralOuPreventiva(mapped.type as WorkOrderType)) {
      mapped = this.enriquecerRegistroComSlaGeralPreventiva(mapped);
    }

    return mapped;
  }

  private async registrarComentarioAutomatico(
    workOrderId: string,
    text: string,
  ): Promise<void> {
    const autorId = this.obterUsuarioLogadoId();

    if (!autorId) {
      return;
    }

    await this.repository.atualizar('workOrder', { id: workOrderId }, {
      ...this.dadosAuditoriaAtualizacaoPrisma(autorId),
      comments: {
        create: {
          author: { connect: { id: autorId } },
          text,
        },
      },
    } as any);
  }

  private normalizarDetalhesDaOrdem<T>(ordem: T): T {
    if (!ordem || typeof ordem !== 'object') {
      return ordem;
    }

    const ordemNormalizada = ordem as T & {
      checklistItems?: unknown[];
      comments?: unknown[];
      evidences?: unknown[];
    };

    return {
      ...ordemNormalizada,
      checklistItems: Array.isArray(ordemNormalizada.checklistItems)
        ? ordemNormalizada.checklistItems
        : [],
      comments: Array.isArray(ordemNormalizada.comments)
        ? ordemNormalizada.comments
        : [],
      evidences: Array.isArray(ordemNormalizada.evidences)
        ? ordemNormalizada.evidences
        : [],
      workOrderPauseHistories: Array.isArray(
        (ordemNormalizada as any).workOrderPauseHistories,
      )
        ? (ordemNormalizada as any).workOrderPauseHistories
        : [],
    };
  }

  private async obterConfigSlaEmpresa(
    companyId: string,
  ): Promise<CorrectiveSlaCompanyConfig> {
    if (this.cachedCompanySlaConfig && this.obterCompanyId() === companyId) {
      return this.cachedCompanySlaConfig;
    }
    const company = await this.prisma.company.findUnique({
      where: { id: companyId },
      select: {
        correctiveSlaDefaultSeconds: true,
        correctiveSlaWindowStart: true,
        correctiveSlaWindowEnd: true,
      },
    });
    const config = normalizarConfigSlaEmpresa(company ?? undefined);
    this.cachedCompanySlaConfig = config;
    return config;
  }

  private mapearEstadoSlaCorretiva(ordem: {
    type: WorkOrderType;
    status: WorkOrderStatus;
    slaStartAt?: Date | null;
    slaPausedAt?: Date | null;
    slaResumedAt?: Date | null;
    slaConsumedSeconds?: number | null;
    slaDeadlineAt?: Date | null;
    slaStatusExtended?: WorkOrderCorrectiveSlaStatus | null;
    slaExceededAt?: Date | null;
    completedAt?: Date | null;
    finalApprovalCompletedAt?: Date | null;
  }) {
    return {
      type: ordem.type,
      status: ordem.status,
      slaStartAt: ordem.slaStartAt ?? null,
      slaPausedAt: ordem.slaPausedAt ?? null,
      slaResumedAt: ordem.slaResumedAt ?? null,
      slaConsumedSeconds: ordem.slaConsumedSeconds ?? 0,
      slaDeadlineAt: ordem.slaDeadlineAt ?? null,
      slaStatusExtended: ordem.slaStatusExtended ?? null,
      slaExceededAt: ordem.slaExceededAt ?? null,
      completedAt: ordem.completedAt ?? null,
      finalApprovalCompletedAt: ordem.finalApprovalCompletedAt ?? null,
    };
  }

  private aplicarJanelaSlaEmpacotadaSeAusente(
    data: Prisma.WorkOrderUpdateInput,
    ordem: CorrectiveSlaOrderSnapshot,
    config: CorrectiveSlaCompanyConfig,
  ): void {
    if (desempacotarJanelaSla(ordem.slaDeadlineHours)) {
      return;
    }
    (data as { slaDeadlineHours?: number }).slaDeadlineHours =
      empacotarJanelaSla(
        config.correctiveSlaWindowStart,
        config.correctiveSlaWindowEnd,
      );
  }

  private extrairSnapshotSlaDaOrdem(
    ordem: CorrectiveSlaOrderSnapshot | Record<string, unknown>,
  ): CorrectiveSlaOrderSnapshot {
    const record = ordem as Record<string, unknown>;
    return {
      slaDeadlineHours: (record.slaDeadlineHours as number | null) ?? null,
      slaStartAt: (record.slaStartAt as Date | null) ?? null,
      slaDeadlineAt: (record.slaDeadlineAt as Date | null) ?? null,
      slaConsumedSeconds: (record.slaConsumedSeconds as number | null) ?? null,
      slaRemainingSeconds:
        (record.slaRemainingSeconds as number | null) ?? null,
      slaExceededAt: (record.slaExceededAt as Date | null) ?? null,
      slaStatusExtended: (record.slaStatusExtended as string | null) ?? null,
    };
  }

  private montarCamposVirtuaisSlaCorretiva(
    record: Record<string, unknown>,
    companyConfig: CorrectiveSlaCompanyConfig,
  ): Pick<
    Record<string, unknown>,
    | 'correctiveSlaTotalSeconds'
    | 'correctiveSlaWindowStart'
    | 'correctiveSlaWindowEnd'
  > {
    const config = resolverConfigSlaDaOrdem(
      this.extrairSnapshotSlaDaOrdem(record),
      companyConfig,
    );
    return {
      correctiveSlaTotalSeconds: config.correctiveSlaDefaultSeconds,
      correctiveSlaWindowStart: config.correctiveSlaWindowStart,
      correctiveSlaWindowEnd: config.correctiveSlaWindowEnd,
    };
  }

  private montarCamposVirtuaisSlaNegativa(
    record: Record<string, unknown>,
    companyConfig: CorrectiveSlaCompanyConfig,
    agora: Date = new Date(),
  ): Pick<
    Record<string, unknown>,
    | 'correctiveSlaOverdueActive'
    | 'correctiveSlaOverdueSeconds'
    | 'correctiveSlaOverdueStatus'
  > {
    const config = resolverConfigSlaDaOrdem(
      this.extrairSnapshotSlaDaOrdem(record),
      companyConfig,
    );
    const budget = config.correctiveSlaDefaultSeconds;
    const negativo = calcularSlaNegativoCorretiva(
      {
        status: record.status as WorkOrderStatus,
        slaStartAt: (record.slaStartAt as Date | null) ?? null,
        slaDeadlineAt: (record.slaDeadlineAt as Date | null) ?? null,
        slaPausedAt: (record.slaPausedAt as Date | null) ?? null,
        slaResumedAt: (record.slaResumedAt as Date | null) ?? null,
        slaConsumedSeconds: (record.slaConsumedSeconds as number | null) ?? 0,
        slaStatusExtended:
          (record.slaStatusExtended as WorkOrderCorrectiveSlaStatus | null) ??
          null,
        completedAt: (record.completedAt as Date | null) ?? null,
        finalApprovalCompletedAt:
          (record.finalApprovalCompletedAt as Date | null) ?? null,
      },
      config,
      budget,
      agora,
    );
    return {
      correctiveSlaOverdueActive: negativo.isOverdue,
      correctiveSlaOverdueSeconds: negativo.overdueSeconds,
      correctiveSlaOverdueStatus: negativo.overdueStatus,
    };
  }

  private async resolverConfigSlaDaOrdem(
    ordem: CorrectiveSlaOrderSnapshot & { companyId: string },
  ): Promise<CorrectiveSlaCompanyConfig> {
    const companyConfig = await this.obterConfigSlaEmpresa(ordem.companyId);
    return resolverConfigSlaDaOrdem(
      this.extrairSnapshotSlaDaOrdem(ordem),
      companyConfig,
    );
  }

  private ehOsGeralOuPreventiva(type?: WorkOrderType | null): boolean {
    return type === WorkOrderType.GENERAL || type === WorkOrderType.PREVENTIVE;
  }

  private validarDueDateObrigatorioGeralPreventiva(
    dueDate: Date | null | undefined,
  ): void {
    if (!dueDate) {
      throw new BadRequestException(
        'Prazo é obrigatório para OS Geral e Preventiva.',
      );
    }
  }

  private resolverDueDateEfetivoNoPayload(
    data: CreateWorkOrderDto | UpdateWorkOrderDto,
    ordemAtual?: { dueDate?: Date | null },
  ): Date | null {
    if (Object.prototype.hasOwnProperty.call(data, 'dueDate')) {
      const raw = (data as { dueDate?: unknown }).dueDate;
      if (raw === null || raw === undefined) {
        return null;
      }
      if (raw instanceof Date) {
        return raw;
      }
      if (typeof raw === 'string') {
        const dia = extrairDiaCivilDoPrazo(raw);
        return dia ? diaCivilParaDatePostgres(dia) : null;
      }
      return null;
    }
    return ordemAtual?.dueDate ?? null;
  }

  private aplicarSlaStatusGeralPreventiva(
    data:
      | CreateWorkOrderDto
      | UpdateWorkOrderDto
      | Prisma.WorkOrderUpdateInput
      | Prisma.WorkOrderUncheckedUpdateInput,
    status: WorkOrderStatus,
    dueDateExplicito?: Date | null,
    completedAtExplicito?: Date | null,
  ): void {
    const dueDate =
      dueDateExplicito !== undefined
        ? dueDateExplicito
        : this.resolverDueDateEfetivoNoPayload(
            data as CreateWorkOrderDto | UpdateWorkOrderDto,
          );
    if (!dueDate) {
      return;
    }
    (data as { slaStatus?: WorkOrderSlaStatus }).slaStatus =
      this.generalPreventiveSlaService.calcularSlaStatus(
        dueDate,
        status,
        new Date(),
        completedAtExplicito,
      );
  }

  private enriquecerRegistroComSlaGeralPreventiva(
    record: Record<string, unknown>,
  ): Record<string, unknown> {
    const dueDate = (record.dueDate as Date | null) ?? null;
    if (!dueDate) {
      return record;
    }
    const status = record.status as WorkOrderStatus;
    const completedAt = (record.completedAt as Date | null) ?? null;
    return {
      ...record,
      slaStatus: this.generalPreventiveSlaService.calcularSlaStatus(
        dueDate,
        status,
        new Date(),
        completedAt,
      ),
    };
  }

  private enriquecerRegistroComSlaCorretiva(
    record: Record<string, unknown>,
    companyConfig: CorrectiveSlaCompanyConfig,
  ): Record<string, unknown> {
    if (record.type !== WorkOrderType.CORRECTIVE) {
      return record;
    }

    const agora = new Date();
    const virtuais = this.montarCamposVirtuaisSlaCorretiva(
      record,
      companyConfig,
    );
    const virtuaisNegativos = this.montarCamposVirtuaisSlaNegativa(
      record,
      companyConfig,
      agora,
    );
    const status = record.status as WorkOrderStatus;
    const slaStartAt = (record.slaStartAt as Date | null) ?? null;

    if (
      status === WorkOrderStatus.COMPLETED ||
      status === WorkOrderStatus.PAUSED ||
      status === WorkOrderStatus.CANCELLED ||
      !slaStartAt
    ) {
      return {
        ...record,
        slaStatus: null,
        ...virtuais,
        ...virtuaisNegativos,
      };
    }

    const config = resolverConfigSlaDaOrdem(
      this.extrairSnapshotSlaDaOrdem(record),
      companyConfig,
    );
    const snapshot = this.workOrderSlaService.calcularSnapshot(
      {
        type: WorkOrderType.CORRECTIVE,
        status,
        slaStartAt,
        slaPausedAt: (record.slaPausedAt as Date | null) ?? null,
        slaResumedAt: (record.slaResumedAt as Date | null) ?? null,
        slaConsumedSeconds: (record.slaConsumedSeconds as number | null) ?? 0,
        slaDeadlineAt: (record.slaDeadlineAt as Date | null) ?? null,
        slaStatusExtended:
          (record.slaStatusExtended as WorkOrderCorrectiveSlaStatus | null) ??
          null,
        slaExceededAt: (record.slaExceededAt as Date | null) ?? null,
        completedAt: (record.completedAt as Date | null) ?? null,
        finalApprovalCompletedAt:
          (record.finalApprovalCompletedAt as Date | null) ?? null,
      },
      config,
      agora,
      { preservarDeadlinePersistido: true },
    );
    if (!snapshot) {
      return {
        ...record,
        slaStatus: null,
        ...virtuais,
        ...virtuaisNegativos,
      };
    }
    const recordComSnapshot = {
      ...record,
      slaStartAt: snapshot.slaStartAt,
      slaPausedAt: snapshot.slaPausedAt,
      slaResumedAt: snapshot.slaResumedAt,
      slaConsumedSeconds: snapshot.slaConsumedSeconds,
      slaRemainingSeconds: snapshot.slaRemainingSeconds,
      slaDeadlineAt:
        (record.slaDeadlineAt as Date | null) ?? snapshot.slaDeadlineAt,
      slaStatusExtended: snapshot.slaStatusExtended,
      slaExceededAt: snapshot.slaExceededAt,
      correctiveSlaTotalSeconds: snapshot.totalBudgetSeconds,
      correctiveSlaWindowStart: config.correctiveSlaWindowStart,
      correctiveSlaWindowEnd: config.correctiveSlaWindowEnd,
    };
    const virtuaisNegativosAtualizados = this.montarCamposVirtuaisSlaNegativa(
      recordComSnapshot,
      companyConfig,
      agora,
    );
    return {
      ...recordComSnapshot,
      slaStatus: null,
      ...virtuaisNegativosAtualizados,
    };
  }

  async notificarLimaresSlaCorretiva(
    workOrderId: string,
    companyId: string,
    title: string,
    snapshot: NonNullable<ReturnType<WorkOrderSlaService['calcularSnapshot']>>,
    flags: {
      slaNearBreachNotifiedAt: Date | null;
      slaOneHourLeftNotifiedAt: Date | null;
      slaBreachedNotifiedAt: Date | null;
    },
  ): Promise<void> {
    await this.workOrderCorrectiveSlaNotificationService.processarAposSnapshot({
      workOrderId,
      companyId,
      workOrderTitle: title,
      actorUserId: this.obterUsuarioLogadoId() ?? 'system',
      snapshot,
      ...flags,
    });
  }

  private dadosAuditoriaAtualizacaoPrisma(
    userId?: string | null,
  ): Prisma.WorkOrderUpdateInput {
    if (!userId) {
      return {};
    }
    return {
      updatedByUser: { connect: { id: userId } },
    };
  }

  /** Técnico que concluiu (ou enviou para análise na corretiva). */
  private dadosAtorCompletedByPrisma(
    userId?: string | null,
  ): Prisma.WorkOrderUpdateInput {
    if (!userId) {
      return {};
    }
    return {
      completedByUser: { connect: { id: userId } },
    };
  }

  /** ADMIN/C2C que aprovou a conclusão (somente corretiva). */
  private dadosAtorApprovedByPrisma(
    userId?: string | null,
  ): Prisma.WorkOrderUpdateInput {
    if (!userId) {
      return {};
    }
    return {
      approvedByUser: { connect: { id: userId } },
    };
  }

  /** Atualizações com FKs escalares (ex.: `columnId`) usam input unchecked. */
  private dadosAuditoriaAtualizacaoUnchecked(
    userId?: string | null,
  ): Pick<Prisma.WorkOrderUncheckedUpdateInput, 'updatedBy'> {
    if (!userId) {
      return {};
    }
    return { updatedBy: userId };
  }

  private removerAuditoriaDoPayloadCliente(
    data: CreateWorkOrderDto | UpdateWorkOrderDto,
  ): void {
    delete (data as { createdBy?: unknown }).createdBy;
    delete (data as { updatedBy?: unknown }).updatedBy;
    delete (data as { createdByUser?: unknown }).createdByUser;
    delete (data as { updatedByUser?: unknown }).updatedByUser;
    delete (data as { startedBy?: unknown }).startedBy;
    delete (data as { completedBy?: unknown }).completedBy;
    delete (data as { approvedBy?: unknown }).approvedBy;
    delete (data as { startedByUser?: unknown }).startedByUser;
    delete (data as { completedByUser?: unknown }).completedByUser;
    delete (data as { approvedByUser?: unknown }).approvedByUser;
  }

  private aplicarAuditoriaCriacao(data: CreateWorkOrderDto): void {
    const userId = this.obterUsuarioLogadoId();
    if (!userId) {
      return;
    }
    const audit = this.dadosAuditoriaCriacaoPrisma(userId);
    Object.assign(data as object, audit);
  }

  private aplicarAuditoriaAtualizacao(data: UpdateWorkOrderDto): void {
    const userId = this.obterUsuarioLogadoId();
    if (!userId) {
      return;
    }
    const audit = this.dadosAuditoriaAtualizacaoPrisma(userId);
    Object.assign(data as object, audit);
  }

  /** Create/update via repositório universal (input checked do Prisma). */
  private dadosAuditoriaCriacaoPrisma(
    userId: string,
  ): Pick<Prisma.WorkOrderCreateInput, 'createdByUser' | 'updatedByUser'> {
    const connect = { connect: { id: userId } };
    return {
      createdByUser: connect,
      updatedByUser: connect,
    };
  }

  /** Corretiva: ignora prazo marcador e SLA legado por data (usa tempo útil). */
  private removerCamposSlaLegadoCompletoDoPayload(
    data: CreateWorkOrderDto | UpdateWorkOrderDto,
  ): void {
    delete (data as { dueDate?: unknown }).dueDate;
    this.removerCamposSlaCalculadoLegadoDoPayload(data);
    this.aplicarSlaStatusNuloParaCorretiva(data);
  }

  /** `slaStatus` legado não se aplica à corretiva; evita o default OK do Prisma. */
  private aplicarSlaStatusNuloParaCorretiva(
    data:
      | CreateWorkOrderDto
      | UpdateWorkOrderDto
      | Prisma.WorkOrderUpdateInput
      | Prisma.WorkOrderUncheckedUpdateInput,
  ): void {
    (data as { slaStatus?: WorkOrderSlaStatus | null }).slaStatus = null;
  }

  /** Preventiva/Geral: ignora apenas SLA calculado por data; mantém `dueDate` como marcador. */
  private removerCamposSlaCalculadoLegadoDoPayload(
    data: CreateWorkOrderDto | UpdateWorkOrderDto,
  ): void {
    delete (data as { slaDeadlineHours?: unknown }).slaDeadlineHours;
    delete (data as { slaStatus?: unknown }).slaStatus;
  }

  private normalizarPrazoMarcadorNoPayload(
    data: CreateWorkOrderDto | UpdateWorkOrderDto,
  ): void {
    if (!Object.prototype.hasOwnProperty.call(data, 'dueDate')) {
      return;
    }
    const raw = (data as { dueDate?: string | null }).dueDate;
    if (raw === null || raw === undefined) {
      return;
    }
    const dia = extrairDiaCivilDoPrazo(raw);
    if (!dia) {
      delete (data as { dueDate?: unknown }).dueDate;
      return;
    }
    (data as Record<string, unknown>).dueDate = diaCivilParaDatePostgres(dia);
  }

  /** Planejamento vinculado à OS passa a COMPLETED quando a OS fica concluída. */
  private async concluirPlanejamentoVinculadoAoFinalizarOs(
    workOrderId: string,
  ): Promise<void> {
    const ordem = await this.prisma.workOrder.findFirst({
      where: { id: workOrderId, deletedAt: null },
      select: { status: true },
    });
    if (!ordem || ordem.status !== WorkOrderStatus.COMPLETED) {
      return;
    }

    await this.prisma.planning.updateMany({
      where: {
        deletedAt: null,
        executionStatus: PlanningExecutionStatus.PENDING,
        workOrder: { id: workOrderId },
      },
      data: {
        executionStatus: PlanningExecutionStatus.COMPLETED,
        completedAt: new Date(),
      },
    });
  }
}
