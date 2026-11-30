'use client';

/**
 * Change an agent's role from Members, beside the people. The same ladder a
 * person reads (Manager, Member) plus "Default for agents" (no role row).
 * Owner and Admin are people's roles: an agent never holds billing, members
 * or the workspace itself.
 */

import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Field, FieldLabel } from '../../primitives/field';
import Loading from '../../primitives/loading';
import {
  Modal,
  ModalBody,
  ModalContent,
  ModalDescription,
  ModalFooter,
  ModalHeader,
  ModalTitle,
} from '../../primitives/modal';
import { errorToast, successToast } from '../../primitives/toast';
import type { AgentRole } from './agent-role';
import { RoleSelect, roleValuesEqual, type RoleValue } from './role-select';

export function AgentRoleDialog({
  accountId,
  target,
  onOpenChange,
  onSave,
  saving,
  rbacEnabled,
}: {
  accountId: string;
  target: AgentRole | null;
  onOpenChange: (open: boolean) => void;
  onSave: (agentName: string, next: RoleValue) => Promise<unknown>;
  saving: boolean;
  rbacEnabled: boolean;
}) {
  const t = useTranslations('agentRole');
  const [picked, setPicked] = useState<RoleValue | null>(null);
  const value = picked ?? target?.value ?? { kind: 'none' };

  return (
    <Modal
      open={target !== null}
      onOpenChange={(open) => {
        if (saving) return;
        if (!open) setPicked(null);
        onOpenChange(open);
      }}
    >
      <ModalContent className="sm:max-w-md">
        <ModalHeader>
          <ModalTitle>{t('dialogTitle', { agent: target?.agentName ?? '' })}</ModalTitle>
          <ModalDescription>{t('dialogDescription')}</ModalDescription>
        </ModalHeader>
        <ModalBody>
          <Field className="gap-1.5">
            <FieldLabel htmlFor="agent-role">{t('role')}</FieldLabel>
            <RoleSelect
              id="agent-role"
              scope="project"
              accountId={accountId}
              value={value}
              onChange={setPicked}
              allowNone
              noneLabel={t('defaultRole')}
              rbacEnabled={rbacEnabled}
              disabled={saving}
            />
          </Field>
        </ModalBody>
        <ModalFooter>
          <Button variant="outline-ghost" size="sm" disabled={saving} onClick={() => onOpenChange(false)}>
            {t('cancel')}
          </Button>
          <Button
            size="sm"
            className="gap-1.5"
            disabled={saving || !target || roleValuesEqual(value, target.value)}
            onClick={() => {
              if (!target) return;
              onSave(target.agentName, value).then(
                () => {
                  successToast(t('roleSaved', { agent: target.agentName }));
                  setPicked(null);
                  onOpenChange(false);
                },
                (e: unknown) => errorToast((e as Error)?.message || t('roleFailed')),
              );
            }}
          >
            {saving ? <Loading className="size-4 shrink-0" /> : null}
            {t('save')}
          </Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
