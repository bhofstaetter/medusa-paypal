import type { IWorkflowEngineService, MedusaContainer } from '@medusajs/framework/types';
import { Modules } from '@medusajs/framework/utils';

export async function runReconciliationJob(container: MedusaContainer) {
  const run: unknown = container
    .resolve<IWorkflowEngineService>(Modules.WORKFLOW_ENGINE)
    .run('job-reconcile-paypal-payments');
  await run;
}
