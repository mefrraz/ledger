/** Implementação local do backend (Postgres + Drizzle). */
import type { Database } from "@/lib/db";
import type { Backend } from "../types";
import * as users from "./users";
import * as clients from "./clients";
import * as projects from "./projects";
import * as workerProjects from "./worker-projects";
import * as workSheets from "./work-sheets";
import * as notifications from "./notifications";
import * as invites from "./invites";
import * as apiKeys from "./api-keys";
import * as weeklyEmailLog from "./weekly-email-log";
import * as emailAutomation from "./email-automation";
import * as rubricas from "./rubricas";
import { listAuditLog } from "@/lib/audit";
import { listEmailLogs } from "@/lib/email-log";

export function createLocalBackend(db: Database): Backend {
  return {
    // Utilizadores / perfis
    listProfiles: (actor, filter) => users.listProfiles(db, actor, filter),
    getProfile: (actor, id) => users.getProfile(db, actor, id),
    getProfileByEmail: (actor, email) => users.getProfileByEmail(db, actor, email),
    createUser: (actor, input) => users.createUser(db, actor, input),
    updateProfile: (actor, id, patch) => users.updateProfile(db, actor, id, patch),
    deleteUser: (actor, id) => users.deleteUser(db, actor, id),
    setUserDisabled: (actor, id, disabled) => users.setUserDisabled(db, actor, id, disabled),
    adminSetPassword: (actor, id, newPassword) => users.adminSetPassword(db, actor, id, newPassword),
    listInviteStates: (actor, emails) => invites.listInviteStates(db, actor, emails),

    // Clientes
    listClients: (actor, options) => clients.listClients(db, actor, options),
    getClient: (actor, id, options) => clients.getClient(db, actor, id, options),
    createClient: (actor, input) => clients.createClient(db, actor, input),
    updateClient: (actor, id, patch) => clients.updateClient(db, actor, id, patch),
    deleteClient: (actor, id) => clients.deleteClient(db, actor, id),

    // Obras
    listProjects: (actor, filter) => projects.listProjects(db, actor, filter),
    getProject: (actor, id, options) => projects.getProject(db, actor, id, options),
    createProject: (actor, input) => projects.createProject(db, actor, input),
    updateProject: (actor, id, patch) => projects.updateProject(db, actor, id, patch),
    deleteProject: (actor, id) => projects.deleteProject(db, actor, id),

    // Atribuições
    listWorkerProjects: (actor, filter) => workerProjects.listWorkerProjects(db, actor, filter),
    assignWorkerProject: (actor, input) => workerProjects.assignWorkerProject(db, actor, input),
    setWorkerProjectStatus: (actor, workerId, projectId, status) =>
      workerProjects.setWorkerProjectStatus(db, actor, workerId, projectId, status),
    removeWorkerProject: (actor, workerId, projectId) =>
      workerProjects.removeWorkerProject(db, actor, workerId, projectId),
    setWorkerProjects: (actor, workerId, projectIds) =>
      workerProjects.setWorkerProjects(db, actor, workerId, projectIds),
    listPendingProjectRequests: (actor) => workerProjects.listPendingProjectRequests(db, actor),

    // Folhas / entradas
    listWorkSheets: (actor, filter) => workSheets.listWorkSheets(db, actor, filter),
    getWorkSheet: (actor, id, options) => workSheets.getWorkSheet(db, actor, id, options),
    getWorkSheetByKey: (actor, key, options) => workSheets.getWorkSheetByKey(db, actor, key, options),
    createWorkSheet: (actor, input) => workSheets.createWorkSheet(db, actor, input),
    updateWorkSheet: (actor, id, patch) => workSheets.updateWorkSheet(db, actor, id, patch),
    saveWorkSheetWithEntries: (actor, input) => workSheets.saveWorkSheetWithEntries(db, actor, input),
    deleteWorkSheet: (actor, id) => workSheets.deleteWorkSheet(db, actor, id),
    validateWorkSheet: (actor, id) => workSheets.validateWorkSheet(db, actor, id),
    validateWorkSheets: (actor, ids) => workSheets.validateWorkSheets(db, actor, ids),
    listWorkEntries: (actor, sheetId) => workSheets.listWorkEntries(db, actor, sheetId),
    upsertWorkEntries: (actor, sheetId, entries) => workSheets.upsertWorkEntries(db, actor, sheetId, entries),
    deleteWorkEntry: (actor, id) => workSheets.deleteWorkEntry(db, actor, id),

    // Notificações
    listNotifications: (actor, filter) => notifications.listNotifications(db, actor, filter),
    countUnreadNotifications: (actor) => notifications.countUnreadNotifications(db, actor),
    markNotificationRead: (actor, id) => notifications.markNotificationRead(db, actor, id),
    markAllNotificationsRead: (actor) => notifications.markAllNotificationsRead(db, actor),
    clearNotifications: (actor) => notifications.clearNotifications(db, actor),
    markNotificationsEmailed: (actor, ids) => notifications.markNotificationsEmailed(db, actor, ids),
    createNotification: (actor, input) => notifications.createNotification(db, actor, input),

    // Convites
    listInvites: (actor) => invites.listInvites(db, actor),
    createInvite: (actor, input) => invites.createInvite(db, actor, input),
    deleteInvite: (actor, id) => invites.deleteInvite(db, actor, id),
    checkInvite: (code, appConfig) => invites.checkInvite(db, code, appConfig),
    consumeInvite: (actor, inviteId, userId) => invites.consumeInvite(db, actor, inviteId, userId),
    createInviteToken: (actor, input) => invites.createInviteToken(db, actor, input),
    listInviteTokens: (actor, filter) => invites.listInviteTokens(db, actor, filter),
    revokeInviteToken: (actor, id) => invites.revokeInviteToken(db, actor, id),

    // API keys
    authenticateApiKey: (rawKey) => apiKeys.authenticateApiKey(db, rawKey),
    listApiKeys: (actor) => apiKeys.listApiKeys(db, actor),
    createApiKey: (actor, input) => apiKeys.createApiKey(db, actor, input),
    revokeApiKey: (actor, id) => apiKeys.revokeApiKey(db, actor, id),

    // Dedup emails semanais
    listWeeklyEmailLog: (actor, filter) => weeklyEmailLog.listWeeklyEmailLog(db, actor, filter),
    recordWeeklyEmail: (actor, input) => weeklyEmailLog.recordWeeklyEmail(db, actor, input),

    // Emails automáticos (agenda configurável; admin/RH)
    getEmailAutomationSettings: (actor) => emailAutomation.getEmailAutomationSettings(db, actor),
    updateEmailAutomationSettings: (actor, input) =>
      emailAutomation.updateEmailAutomationSettings(db, actor, input),

    // Auditoria e registo de emails (leitura apenas)
    listAuditLog: (actor, filter) => listAuditLog(db, actor, filter),
    listEmailLog: (actor, filter) => listEmailLogs(db, actor, filter),

    // Rubricas
    listRubricas: (actor, filter) => rubricas.listRubricas(db, actor, filter),
    getRubrica: (actor, bucket, path) => rubricas.getRubrica(db, actor, bucket, path),
    createRubrica: (actor, input) => rubricas.createRubrica(db, actor, input),
    deleteRubricaMetadata: (actor, bucket, path) => rubricas.deleteRubricaMetadata(db, actor, bucket, path),
  };
}
