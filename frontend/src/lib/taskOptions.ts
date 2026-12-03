// Hook centralizado para opções de tarefa (Tipo/Prioridade/Estado/Recorrência).
// Resolve as opções configuradas no workspace, com fallback para os defaults,
// e disponibiliza funções `lookup*` para obter a TaskOption (com cor + label) a
// partir do valor guardado na tarefa. Garante que opções customizadas
// adicionadas em Definições aparecem em todos os sítios com a sua cor própria.

import { useAuthStore } from '../store';
import {
  TaskOption,
  DEFAULT_TASK_TYPES,
  EXTRA_TASK_TYPES,
  DEFAULT_TASK_PRIORITIES,
  DEFAULT_TASK_STATUSES,
  DEFAULT_TASK_RECURRENCES,
  DEFAULT_TASK_TITLES,
  DEFAULT_TASK_FIELD_LABELS,
} from './api';

const placeholder = (value: string): TaskOption => ({ value, label: value, color: '#94A3B8' });

export function useTaskOptions() {
  const { workspace } = useAuthStore();

  const types: TaskOption[] = ((workspace?.taskTypes as TaskOption[] | undefined)?.length
    ? (workspace!.taskTypes as TaskOption[])
    : DEFAULT_TASK_TYPES);
  const priorities: TaskOption[] = ((workspace?.taskPriorities as TaskOption[] | undefined)?.length
    ? (workspace!.taskPriorities as TaskOption[])
    : DEFAULT_TASK_PRIORITIES);
  const statuses: TaskOption[] = ((workspace?.taskStatuses as TaskOption[] | undefined)?.length
    ? (workspace!.taskStatuses as TaskOption[])
    : DEFAULT_TASK_STATUSES);
  const recurrences: TaskOption[] = ((workspace?.taskRecurrences as TaskOption[] | undefined)?.length
    ? (workspace!.taskRecurrences as TaskOption[])
    : DEFAULT_TASK_RECURRENCES);
  const titles: TaskOption[] = ((workspace?.taskTitles as TaskOption[] | undefined)?.length
    ? (workspace!.taskTitles as TaskOption[])
    : DEFAULT_TASK_TITLES);

  const lookupType = (v: string | null | undefined): TaskOption =>
    types.find((o) => o.value === v) || EXTRA_TASK_TYPES.find((o) => o.value === v) || DEFAULT_TASK_TYPES.find((o) => o.value === v) || placeholder(v || '');
  const lookupPriority = (v: string | null | undefined): TaskOption =>
    priorities.find((o) => o.value === v) || placeholder(v || '');
  const lookupStatus = (v: string | null | undefined): TaskOption =>
    statuses.find((o) => o.value === v) || placeholder(v || '');
  const lookupRecurrence = (v: string | null | undefined): TaskOption =>
    recurrences.find((o) => o.value === (v || '')) || placeholder(v || '');
  const lookupTitle = (v: string | null | undefined): TaskOption =>
    titles.find((o) => o.value === v) || placeholder(v || '');

  // Labels dos campos — workspace pode renomear "Título" para "Categoria", etc.
  const wsLabels = (workspace?.taskFieldLabels as any) || {};
  const labels = {
    title: wsLabels.title || DEFAULT_TASK_FIELD_LABELS.title,
    description: wsLabels.description || DEFAULT_TASK_FIELD_LABELS.description,
    type: wsLabels.type || DEFAULT_TASK_FIELD_LABELS.type,
    priority: wsLabels.priority || DEFAULT_TASK_FIELD_LABELS.priority,
    dueAt: wsLabels.dueAt || DEFAULT_TASK_FIELD_LABELS.dueAt,
    assignee: wsLabels.assignee || DEFAULT_TASK_FIELD_LABELS.assignee,
    contact: wsLabels.contact || DEFAULT_TASK_FIELD_LABELS.contact,
  };

  return { types, priorities, statuses, recurrences, titles, labels, lookupType, lookupPriority, lookupStatus, lookupRecurrence, lookupTitle };
}
