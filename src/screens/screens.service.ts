import { Injectable, Logger, NotFoundException, OnModuleInit, Optional } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { ChangeLogService } from '../common/audit/audit.service';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import {
  invalidateMasterBundleCache,
  invalidateUserAuthCache,
} from '../common/utils/app-cache.util';
import {
  CopyScreenAuthDto,
  SaveScreenDto,
  SaveScreenUsersAuthDto,
  SaveUserScreenAuthDto,
  SyncMenuCatalogItemDto,
} from './dto/screens.dto';
import { CANONICAL_MENU_SCREENS, CanonicalMenuScreen } from './menu-screen-catalog';

@Injectable()
export class ScreensService implements OnModuleInit {
  private readonly logger = new Logger(ScreensService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    @Optional() private readonly changeLogService?: ChangeLogService,
  ) {}

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    if (typeof this.prisma?.screen?.findMany !== 'function') return;
    try {
      const res = await this.syncMenuCatalog();
      if (res.createdScreens > 0 || res.updatedRoutes > 0) {
        this.logger.log(
          `Synced menu screen catalog: +${res.createdScreens} screen(s), ${res.updatedRoutes} route(s) normalized, ${res.createdAuthRows} default authorization row(s).`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `Menu catalog auto-sync skipped during startup: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async listScreens() {
    const rows = await this.prisma.screen.findMany({ orderBy: { id: 'asc' } });

    // Compute per-screen authorized user counts in one lightweight read when available
    const authorizedByScreenDbId = new Map<number, number>();
    if (typeof this.prisma?.userScreenAuthorization?.findMany === 'function') {
      const authSummary = await this.prisma.userScreenAuthorization.findMany({
        where: { canAccess: true },
        select: { screenId: true },
      });
      for (const a of authSummary || []) {
        authorizedByScreenDbId.set(a.screenId, (authorizedByScreenDbId.get(a.screenId) || 0) + 1);
      }
    }

    return rows.map((s) => ({
      id: s.id,
      screenId: s.screenId,
      formId: s.formId,
      screenName: s.screenName,
      category: s.category,
      routeKey: s.routeKey,
      iconName: s.iconName || 'LayoutGrid',
      description: s.description || '',
      makerCheckerType: s.makerCheckerType,
      status: s.isActive ? 'Active' : 'Inactive',
      supportedActions: s.supportedActions,
      authorizedUsersCount: authorizedByScreenDbId.get(s.id) || 0,
    }));
  }

  async listMenuTree() {
    return this.prisma.menuNode.findMany({ orderBy: { menuId: 'asc' } });
  }

  /**
   * Synchronizes all canonical menus (and any optional custom menu entries) into FormMaster + Screen
   * and ensures every user has deterministic UserScreenAuthorization rows
   * (ADM = Full Access, non-ADM = No Access until explicitly granted).
   */
  async syncMenuCatalog(
    actor?: AuthenticatedUser,
    customItems?: SyncMenuCatalogItemDto[],
  ) {
    const mergedMap = new Map<string, CanonicalMenuScreen>();
    for (const item of CANONICAL_MENU_SCREENS) {
      mergedMap.set(item.screenId.toUpperCase(), item);
    }
    for (const custom of customItems || []) {
      const sid = String(custom.screenId || '').trim().toUpperCase();
      if (!sid || mergedMap.has(sid)) continue;
      const fid = String(custom.formId || sid.replace(/^SCR-/, 'FRM-')).trim().toUpperCase();
      mergedMap.set(sid, {
        screenId: sid,
        formId: fid,
        screenName: String(custom.screenName || sid).trim(),
        category: (custom.category as CanonicalMenuScreen['category']) || 'Operations',
        module: custom.category || 'Operations',
        routeKey: String(custom.routeKey || '').trim(),
        makerCheckerType: custom.makerCheckerType || 'Standard',
        defaultPrefix: `${fid.replace(/^FRM-/, '').slice(0, 6)}-`,
        isTransactional: custom.category === 'Operations',
        description: custom.description || '',
      });
    }
    const catalog = Array.from(mergedMap.values());

    const [existingForms, existingScreens, allUsers] = await Promise.all([
      this.prisma.formMaster.findMany({ select: { formId: true } }),
      this.prisma.screen.findMany({ select: { id: true, screenId: true, routeKey: true, formId: true } }),
      typeof this.prisma.user?.findMany === 'function'
        ? this.prisma.user.findMany({ select: { id: true, role: { select: { code: true } } } })
        : Promise.resolve([]),
    ]);

    const existingFormIds = new Set(existingForms.map((f) => f.formId));
    const existingScreenById = new Map(existingScreens.map((s) => [s.screenId, s]));

    const missingForms = catalog
      .filter((c) => !existingFormIds.has(c.formId))
      .map((c) => ({
        formId: c.formId,
        formName: c.screenName,
        category: c.category,
        module: c.module,
        screenId: c.screenId,
        routeKey: c.routeKey,
        defaultPrefix: c.defaultPrefix,
        defaultNumDigits: 4,
        isTransactional: c.isTransactional,
        makerCheckerType: c.makerCheckerType,
        description: c.description,
        isActive: true,
        ...(actor ? { createUserId: actor.id, updateUserId: actor.id } : {}),
      }));

    if (missingForms.length > 0 && typeof this.prisma.formMaster.createMany === 'function') {
      await this.prisma.formMaster.createMany({ data: missingForms, skipDuplicates: true });
    }

    const missingScreens = catalog
      .filter((c) => !existingScreenById.has(c.screenId))
      .map((c) => ({
        screenId: c.screenId,
        formId: c.formId,
        screenName: c.screenName,
        category: c.category,
        routeKey: c.routeKey,
        iconName: 'LayoutGrid',
        description: c.description,
        makerCheckerType: c.makerCheckerType,
        supportedActions: ['view', 'create', 'edit', 'approve', 'export'],
        isActive: true,
        ...(actor ? { createUserId: actor.id, updateUserId: actor.id } : {}),
      }));

    if (missingScreens.length > 0 && typeof this.prisma.screen.createMany === 'function') {
      await this.prisma.screen.createMany({ data: missingScreens, skipDuplicates: true });
    }

    // Upgrade legacy coarse routeKeys (e.g. "cash-deposit" -> "cash-deposit:step1-collection")
    const routesToUpgrade = catalog.filter((c) => {
      const existing = existingScreenById.get(c.screenId);
      if (!existing) return false;
      if (existing.routeKey === c.routeKey) return false;
      return Boolean(c.legacyRouteKeys?.includes(existing.routeKey));
    });

    if (routesToUpgrade.length > 0 && typeof this.prisma.screen.update === 'function') {
      await Promise.all(
        routesToUpgrade.map((c) => {
          const existing = existingScreenById.get(c.screenId)!;
          return this.prisma.screen.update({
            where: { id: existing.id },
            data: {
              routeKey: c.routeKey,
              screenName: c.screenName,
              ...(actor ? { updateUserId: actor.id } : {}),
            },
          });
        }),
      );
    }

    // Ensure every user has deterministic authorization rows for all screens (skipDuplicates keeps existing grants intact!)
    let createdAuthRows = 0;
    if (allUsers.length > 0 && typeof this.prisma.userScreenAuthorization?.createMany === 'function') {
      const currentScreens = await this.prisma.screen.findMany({ select: { id: true } });
      const existingAuthPairs = await this.prisma.userScreenAuthorization.findMany({
        select: { userId: true, screenId: true },
      });
      const existingPairSet = new Set(existingAuthPairs.map((p) => `${p.userId}:${p.screenId}`));

      const missingAuths: Array<{
        userId: number;
        screenId: number;
        authLevel: number;
        canAccess: boolean;
        canCreate: boolean;
        canEdit: boolean;
        canApprove: boolean;
        canExport: boolean;
        createUserId?: number;
        updateUserId?: number;
      }> = [];

      for (const u of allUsers) {
        const isAdmin = u.role?.code === 'ADM';
        for (const scr of currentScreens) {
          if (existingPairSet.has(`${u.id}:${scr.id}`)) continue;
          missingAuths.push({
            userId: u.id,
            screenId: scr.id,
            authLevel: isAdmin ? 0 : 6,
            canAccess: isAdmin,
            canCreate: isAdmin,
            canEdit: isAdmin,
            canApprove: isAdmin,
            canExport: isAdmin,
            ...(actor ? { createUserId: actor.id, updateUserId: actor.id } : {}),
          });
        }
      }

      if (missingAuths.length > 0) {
        const res = await this.prisma.userScreenAuthorization.createMany({
          data: missingAuths,
          skipDuplicates: true,
        });
        createdAuthRows = res?.count ?? missingAuths.length;
      }
    }

    if (actor && (missingScreens.length > 0 || routesToUpgrade.length > 0)) {
      await this.auditService.log({
        entityType: 'screen',
        entityId: 0,
        docNo: 'MENU-SYNC',
        action: 'SYNC',
        step: `Synchronized menu catalog (+${missingScreens.length} screens, ${routesToUpgrade.length} normalized routes, +${createdAuthRows} default auth rows)`,
        performedById: actor.id,
        performedByName: actor.fullName,
      });
    }

    if (missingScreens.length > 0 || routesToUpgrade.length > 0 || createdAuthRows > 0) {
      invalidateUserAuthCache();
      invalidateMasterBundleCache();
    }

    const screens = await this.listScreens();
    return {
      totalScreens: screens.length,
      createdScreens: missingScreens.length,
      updatedRoutes: routesToUpgrade.length,
      createdAuthRows,
      screens,
    };
  }

  async saveScreen(actor: AuthenticatedUser, dto: SaveScreenDto) {
    const screenId = dto.screenId.trim().toUpperCase();
    const formId = dto.formId.trim().toUpperCase();
    const isActive = dto.status ? dto.status === 'Active' : true;

    const saved = await this.prisma.$transaction(
      async (tx) => {
        const existingScreen = await tx.screen.findUnique({ where: { screenId } });
        // Ensure FormMaster exists for referential integrity
        await tx.formMaster.upsert({
          where: { formId },
          create: {
            formId,
            formName: dto.screenName.trim(),
            category: dto.category,
            module: dto.category,
            screenId,
            routeKey: dto.routeKey,
            defaultPrefix: dto.defaultPrefix || `${formId.slice(4, 7)}-`,
            defaultNumDigits: dto.defaultNumDigits || 4,
            isTransactional: dto.isTransactional ?? dto.category === 'Operations',
            makerCheckerType: dto.makerCheckerType || 'Standard',
            description: dto.description || '',
            isActive,
            createUserId: actor.id,
            updateUserId: actor.id,
          },
          update: {
            formName: dto.screenName.trim(),
            category: dto.category,
            screenId,
            routeKey: dto.routeKey,
            makerCheckerType: dto.makerCheckerType || 'Standard',
            description: dto.description || '',
            isActive,
            updateUserId: actor.id,
          },
        });

        const screen = await tx.screen.upsert({
          where: { screenId },
          create: {
            screenId,
            formId,
            screenName: dto.screenName.trim(),
            category: dto.category,
            routeKey: dto.routeKey,
            iconName: dto.iconName || 'LayoutGrid',
            description: dto.description || '',
            makerCheckerType: dto.makerCheckerType || 'Standard',
            supportedActions: dto.supportedActions || ['view', 'create', 'edit', 'approve', 'export'],
            isActive,
            createUserId: actor.id,
            updateUserId: actor.id,
          },
          update: {
            formId,
            screenName: dto.screenName.trim(),
            category: dto.category,
            routeKey: dto.routeKey,
            iconName: dto.iconName || 'LayoutGrid',
            description: dto.description || '',
            makerCheckerType: dto.makerCheckerType || 'Standard',
            supportedActions: dto.supportedActions || ['view', 'create', 'edit', 'approve', 'export'],
            isActive,
            updateUserId: actor.id,
          },
        });

        // Apply any explicit initial authorizations provided when adding/editing the screen
        const explicitUserIds = new Set<number>();
        if (Array.isArray(dto.initialAuthorizations) && dto.initialAuthorizations.length > 0) {
          const BATCH_SIZE = 12;
          for (let i = 0; i < dto.initialAuthorizations.length; i += BATCH_SIZE) {
            const batch = dto.initialAuthorizations.slice(i, i + BATCH_SIZE);
            await Promise.all(
              batch.map((item) => {
                explicitUserIds.add(item.userId);
                return tx.userScreenAuthorization.upsert({
                  where: { userId_screenId: { userId: item.userId, screenId: screen.id } },
                  create: {
                    userId: item.userId,
                    screenId: screen.id,
                    authLevel: item.authLevel,
                    canAccess: Boolean(item.canAccess),
                    canCreate: Boolean(item.canCreate),
                    canEdit: Boolean(item.canEdit),
                    canApprove: Boolean(item.canApprove),
                    canExport: Boolean(item.canExport),
                    createUserId: actor.id,
                    updateUserId: actor.id,
                  },
                  update: {
                    authLevel: item.authLevel,
                    canAccess: Boolean(item.canAccess),
                    canCreate: Boolean(item.canCreate),
                    canEdit: Boolean(item.canEdit),
                    canApprove: Boolean(item.canApprove),
                    canExport: Boolean(item.canExport),
                    updateUserId: actor.id,
                  },
                });
              }),
            );
          }
        }

        // Guarantee every remaining existing user has a deterministic authorization row for newly added screens
        // (ADM = Full Access, non-ADM = explicit No Access until configured)
        if (
          !existingScreen &&
          typeof tx.user?.findMany === 'function' &&
          typeof tx.userScreenAuthorization?.createMany === 'function'
        ) {
          const allUsers = await tx.user.findMany({
            select: { id: true, role: { select: { code: true } } },
          });
          const defaultRows = allUsers
            .filter((u) => !explicitUserIds.has(u.id))
            .map((u) => {
              const isAdmin = u.role?.code === 'ADM';
              return {
                userId: u.id,
                screenId: screen.id,
                authLevel: isAdmin ? 0 : 6,
                canAccess: isAdmin,
                canCreate: isAdmin,
                canEdit: isAdmin,
                canApprove: isAdmin,
                canExport: isAdmin,
                createUserId: actor.id,
                updateUserId: actor.id,
              };
            });
          if (defaultRows.length > 0) {
            await tx.userScreenAuthorization.createMany({
              data: defaultRows,
              skipDuplicates: true,
            });
          }
        }

        if (this.changeLogService) {
          if (existingScreen) {
            await this.changeLogService.logUpdate({
              tableName: 'Screen',
              recordId: screen.id,
              recordCode: screen.screenId,
              oldValues: existingScreen,
              newValues: screen,
              actor,
              tx,
            });
          } else {
            await this.changeLogService.logCreate({
              tableName: 'Screen',
              recordId: screen.id,
              recordCode: screen.screenId,
              newValues: screen,
              actor,
              tx,
            });
          }
        }

        await this.auditService.log({
          entityType: 'screen',
          entityId: screen.id,
          docNo: screen.screenId,
          action: 'SAVE',
          step: `Saved screen ${screen.screenId} (${screen.screenName})${explicitUserIds.size > 0 ? ` with ${explicitUserIds.size} user authorization(s)` : ''}`,
          performedById: actor.id,
          performedByName: actor.fullName,
          tx,
        });

        return screen;
      },
      { timeout: 20000 },
    );

    invalidateUserAuthCache();
    invalidateMasterBundleCache();

    return {
      id: saved.id,
      screenId: saved.screenId,
      formId: saved.formId,
      screenName: saved.screenName,
      category: saved.category,
      routeKey: saved.routeKey,
      iconName: saved.iconName,
      description: saved.description,
      makerCheckerType: saved.makerCheckerType,
      status: saved.isActive ? 'Active' : 'Inactive',
      supportedActions: saved.supportedActions,
    };
  }

  /**
   * Screen-centric authorization setup: configures access for ONE screen across ALL selected users
   * in a single transaction (ideal right after adding a new menu or screen).
   */
  async saveScreenAuthorizationsForUsers(
    actor: AuthenticatedUser,
    screenIdParam: string,
    dto: SaveScreenUsersAuthDto,
  ) {
    const cleanId = String(screenIdParam || '').trim().toUpperCase();
    const screen = await this.prisma.screen.findFirst({
      where: { OR: [{ screenId: cleanId }, { formId: cleanId }] },
    });
    if (!screen) {
      throw new NotFoundException(`Screen "${cleanId}" not found.`);
    }

    const updatedByUserId: Record<number, Record<string, unknown>> = {};

    await this.prisma.$transaction(
      async (tx) => {
        const BATCH_SIZE = 12;
        const items = dto.userAuthorizations || [];
        for (let i = 0; i < items.length; i += BATCH_SIZE) {
          const batch = items.slice(i, i + BATCH_SIZE);
          await Promise.all(
            batch.map(async (item) => {
              const payload = {
                authLevel: item.authLevel,
                canAccess: Boolean(item.canAccess),
                canCreate: Boolean(item.canCreate),
                canEdit: Boolean(item.canEdit),
                canApprove: Boolean(item.canApprove),
                canExport: Boolean(item.canExport),
              };
              await tx.userScreenAuthorization.upsert({
                where: { userId_screenId: { userId: item.userId, screenId: screen.id } },
                create: {
                  userId: item.userId,
                  screenId: screen.id,
                  ...payload,
                  createUserId: actor.id,
                  updateUserId: actor.id,
                },
                update: {
                  ...payload,
                  updateUserId: actor.id,
                },
              });
              updatedByUserId[item.userId] = {
                screenId: screen.screenId,
                formId: screen.formId,
                ...payload,
              };
            }),
          );
        }

        if (this.changeLogService) {
          await this.changeLogService.logUpdate({
            tableName: 'UserScreenAuthorization',
            recordId: screen.id,
            recordCode: screen.screenId,
            oldValues: {},
            newValues: { screenId: screen.screenId, updatedUsers: items.length },
            description: `Configured screen ${screen.screenId} (${screen.screenName}) authorization for ${items.length} user(s)`,
            actor,
            tx,
          });
        }

        await this.auditService.log({
          entityType: 'screen_authorization',
          entityId: screen.id,
          docNo: screen.screenId,
          action: 'UPDATE',
          step: `Updated authorizations for screen ${screen.screenId} across ${items.length} user(s)`,
          performedById: actor.id,
          performedByName: actor.fullName,
          tx,
        });
      },
      { timeout: 20000 },
    );

    invalidateUserAuthCache();

    return {
      screenId: screen.screenId,
      formId: screen.formId,
      updatedUsersCount: Object.keys(updatedByUserId).length,
      authorizationsByUserId: updatedByUserId,
    };
  }

  async getAllUserAuthorizationsMap() {
    const auths = await this.prisma.userScreenAuthorization.findMany({
      include: { screen: true },
    });
    const map: Record<number, Record<string, unknown>> = {};
    for (const a of auths) {
      if (!map[a.userId]) map[a.userId] = {};
      const entry = {
        screenId: a.screen.screenId,
        formId: a.screen.formId,
        canAccess: a.canAccess,
        canCreate: a.canCreate,
        canEdit: a.canEdit,
        canApprove: a.canApprove,
        canExport: a.canExport,
        authLevel: a.authLevel,
      };
      map[a.userId][a.screen.screenId] = entry;
      map[a.userId][a.screen.formId] = entry;
    }
    return map;
  }

  async getUserAuthorizations(userId: number) {
    const auths = await this.prisma.userScreenAuthorization.findMany({
      where: { userId },
      include: { screen: true },
    });
    const result: Record<string, unknown> = {};
    for (const a of auths) {
      const entry = {
        screenId: a.screen.screenId,
        formId: a.screen.formId,
        canAccess: a.canAccess,
        canCreate: a.canCreate,
        canEdit: a.canEdit,
        canApprove: a.canApprove,
        canExport: a.canExport,
        authLevel: a.authLevel,
      };
      result[a.screen.screenId] = entry;
      result[a.screen.formId] = entry;
    }
    return result;
  }

  async saveUserAuthorizations(
    actor: AuthenticatedUser,
    userId: number,
    dto: SaveUserScreenAuthDto,
  ) {
    const [user, screens] = await Promise.all([
      this.prisma.user.findUnique({ where: { id: userId } }),
      this.prisma.screen.findMany(),
    ]);
    if (!user) throw new NotFoundException(`User #${userId} not found.`);

    const byScreenId = new Map(screens.map((s) => [s.screenId, s]));
    const byFormId = new Map(screens.map((s) => [s.formId, s]));

    const resultMap = await this.prisma.$transaction(
      async (tx) => {
        const existingAuths = await tx.userScreenAuthorization.findMany({
          where: { userId },
          include: { screen: true },
        });

        const existingByScreenDbId = new Map(existingAuths.map((a) => [a.screenId, a]));
        const oldMap: Record<string, unknown> = {};
        const finalByScreenDbId = new Map<
          number,
          {
            screen: { id: number; screenId: string; formId: string };
            authLevel: number;
            canAccess: boolean;
            canCreate: boolean;
            canEdit: boolean;
            canApprove: boolean;
            canExport: boolean;
          }
        >();

        for (const a of existingAuths) {
          const snapshot = {
            canAccess: a.canAccess,
            canCreate: a.canCreate,
            canEdit: a.canEdit,
            canApprove: a.canApprove,
            canExport: a.canExport,
            authLevel: a.authLevel,
          };
          oldMap[a.screen.screenId] = snapshot;
          finalByScreenDbId.set(a.screenId, {
            screen: a.screen,
            ...snapshot,
          });
        }

        const newMap: Record<string, unknown> = { ...oldMap };
        const changedEntries: Array<{
          screenDbId: number;
          nextEntry: {
            authLevel: number;
            canAccess: boolean;
            canCreate: boolean;
            canEdit: boolean;
            canApprove: boolean;
            canExport: boolean;
          };
        }> = [];

        const seenScreenDbIds = new Set<number>();
        for (const [key, val] of Object.entries(dto.authorizations)) {
          const screen = byScreenId.get(val.screenId || key) || byFormId.get(val.formId || key);
          if (!screen || seenScreenDbIds.has(screen.id)) continue;
          seenScreenDbIds.add(screen.id);

          const nextEntry = {
            authLevel: val.authLevel,
            canAccess: Boolean(val.canAccess),
            canCreate: Boolean(val.canCreate),
            canEdit: Boolean(val.canEdit),
            canApprove: Boolean(val.canApprove),
            canExport: Boolean(val.canExport),
          };
          newMap[screen.screenId] = nextEntry;
          finalByScreenDbId.set(screen.id, { screen, ...nextEntry });

          const prev = existingByScreenDbId.get(screen.id);
          const isUnchanged =
            prev &&
            prev.authLevel === nextEntry.authLevel &&
            prev.canAccess === nextEntry.canAccess &&
            prev.canCreate === nextEntry.canCreate &&
            prev.canEdit === nextEntry.canEdit &&
            prev.canApprove === nextEntry.canApprove &&
            prev.canExport === nextEntry.canExport;

          if (!isUnchanged) {
            changedEntries.push({ screenDbId: screen.id, nextEntry });
          }
        }

        // Execute only modified screen upserts in parallel batches (avoids slow sequential WAN round-trips)
        if (changedEntries.length > 0) {
          const BATCH_SIZE = 12;
          for (let i = 0; i < changedEntries.length; i += BATCH_SIZE) {
            const batch = changedEntries.slice(i, i + BATCH_SIZE);
            await Promise.all(
              batch.map(({ screenDbId, nextEntry }) =>
                tx.userScreenAuthorization.upsert({
                  where: { userId_screenId: { userId, screenId: screenDbId } },
                  create: {
                    userId,
                    screenId: screenDbId,
                    ...nextEntry,
                    createUserId: actor.id,
                    updateUserId: actor.id,
                  },
                  update: {
                    ...nextEntry,
                    updateUserId: actor.id,
                  },
                }),
              ),
            );
          }
        }

        if (changedEntries.length > 0 || Object.keys(dto.authorizations).length > 0) {
          if (this.changeLogService) {
            await this.changeLogService.logUpdate({
              tableName: 'UserScreenAuthorization',
              recordId: userId,
              recordCode: user.username,
              oldValues: oldMap,
              newValues: newMap,
              description: `Updated ${changedEntries.length} screen authorization(s) for user ${user.username}`,
              actor,
              tx,
            });
          }

          await this.auditService.log({
            entityType: 'user_screen_authorization',
            entityId: userId,
            action: 'UPDATE',
            step: `Updated ${changedEntries.length} screen authorization(s) for user ${user.username}`,
            performedById: actor.id,
            performedByName: actor.fullName,
            tx,
          });
        }

        // Return full normalized authorization map directly without an extra post-transaction DB query
        const built: Record<string, unknown> = {};
        for (const item of finalByScreenDbId.values()) {
          const entry = {
            screenId: item.screen.screenId,
            formId: item.screen.formId,
            canAccess: item.canAccess,
            canCreate: item.canCreate,
            canEdit: item.canEdit,
            canApprove: item.canApprove,
            canExport: item.canExport,
            authLevel: item.authLevel,
          };
          built[item.screen.screenId] = entry;
          built[item.screen.formId] = entry;
        }
        return built;
      },
      { timeout: 20000 },
    );

    invalidateUserAuthCache(userId);
    return resultMap;
  }

  async copyAuthorizations(actor: AuthenticatedUser, dto: CopyScreenAuthDto) {
    await this.prisma.$transaction(async (tx) => {
      const [sourceUser, targetUser] = await Promise.all([
        tx.user.findUnique({ where: { id: dto.sourceUserId } }),
        tx.user.findUnique({ where: { id: dto.targetUserId } }),
      ]);
      if (!sourceUser) {
        throw new NotFoundException(`Source user #${dto.sourceUserId} not found.`);
      }
      if (!targetUser) {
        throw new NotFoundException(`Target user #${dto.targetUserId} not found.`);
      }
      const sourceAuths = await tx.userScreenAuthorization.findMany({
        where: { userId: dto.sourceUserId },
      });
      await tx.userScreenAuthorization.deleteMany({ where: { userId: dto.targetUserId } });
      if (sourceAuths.length > 0) {
        await tx.userScreenAuthorization.createMany({
          data: sourceAuths.map((s) => ({
            userId: dto.targetUserId,
            screenId: s.screenId,
            authLevel: s.authLevel,
            canAccess: s.canAccess,
            canCreate: s.canCreate,
            canEdit: s.canEdit,
            canApprove: s.canApprove,
            canExport: s.canExport,
            createUserId: actor.id,
            updateUserId: actor.id,
          })),
        });
      }
      if (this.changeLogService) {
        await this.changeLogService.logAction({
          action: 'STATUS_CHANGE',
          tableName: 'UserScreenAuthorization',
          recordId: dto.targetUserId,
          recordCode: targetUser.username,
          newValues: { copiedFromUserId: dto.sourceUserId, screenCount: sourceAuths.length },
          description: `Copied ${sourceAuths.length} screen authorizations from ${sourceUser.username} to ${targetUser.username}`,
          actor,
          tx,
        });
      }
      await this.auditService.log({
        entityType: 'user_screen_authorization',
        entityId: dto.targetUserId,
        action: 'COPY',
        step: `Copied screen authorizations from user #${dto.sourceUserId} to #${dto.targetUserId}`,
        performedById: actor.id,
        performedByName: actor.fullName,
        tx,
      });
    });
    invalidateUserAuthCache(dto.targetUserId);
    return this.getUserAuthorizations(dto.targetUserId);
  }
}
