import { IPaymentGateway } from '@application/contracts/IPaymentGateway';
import { BillingAlertService } from '@application/services/BillingAlertService';
import { BillingEventService } from '@application/services/BillingEventService';
import { RateLimitRepository } from '@infra/databases/dynamodb/RateLimitRepository';
import { AlertGateway } from '@infra/gateways/AlertGateway';
import { Injectable } from '@kernel/decorators/Injectable';
import { logger } from '@shared/logger/logger';

@Injectable()
export class ReconcilePaymentsUseCase {
  static readonly DEFAULT_LOOKBACK_DAYS = 35;

  static readonly MAX_LOOKBACK_DAYS = 365;

  static readonly MARKER_TTL_MARGIN_DAYS = 10;

  constructor(
    private readonly paymentGateway: IPaymentGateway,
    private readonly billingEventService: BillingEventService,
    private readonly rateLimitRepository: RateLimitRepository,
    private readonly alertGateway: AlertGateway,
  ) { }

  async execute({
    lookbackDays = ReconcilePaymentsUseCase.DEFAULT_LOOKBACK_DAYS,
  }: ReconcilePaymentsUseCase.Input = {}): Promise<ReconcilePaymentsUseCase.Output> {
    const markerTtlDays = lookbackDays + ReconcilePaymentsUseCase.MARKER_TTL_MARGIN_DAYS;
    const dueDateFrom = new Date(Date.now() - lookbackDays * 86_400_000).toISOString().slice(0, 10);

    const payments = await this.paymentGateway.listPaidPayments({ dueDateFrom });
    payments.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

    const output: ReconcilePaymentsUseCase.Output = {
      dueDateFrom,
      checked: payments.length,
      activated: [],
      reversed: [],
      pastDue: [],
      unmatched: [],
      failed: [],
    };

    for (const payment of payments) {
      try {
        await this.reconcilePayment(payment, markerTtlDays, output);
      } catch (error) {
        output.failed.push({ paymentId: payment.paymentId, error: this.describeError(error) });
      }
    }

    await this.reconcileReversedPayments(dueDateFrom, markerTtlDays, output);

    await this.reconcileUnpaidPayments(dueDateFrom, markerTtlDays, output);

    logger.info('billing reconciliation', output);

    if (output.activated.length || output.reversed.length || output.unmatched.length || output.failed.length) {
      await this.alert('reconciliação de pagamentos encontrou divergências', [
        `Pagamentos verificados: ${output.checked} (vencimento a partir de ${dueDateFrom}).`,
        '',
        `Ativados pela reconciliação (o webhook não ativou): ${output.activated.length}`,
        ...output.activated.map((item) => `- ${item.paymentId} · vencimento ${item.dueDate} · conta ${item.accountId}`),
        '',
        `Estornos ou chargebacks aplicados pela reconciliação (o webhook não aplicou): ${output.reversed.length}`,
        ...output.reversed.map((item) => `- ${item.paymentId} · vencimento ${item.dueDate} · conta ${item.accountId}`),
        '',
        `Pagos ou estornados sem conta correspondente (conferir no painel): ${output.unmatched.length}`,
        ...output.unmatched.map((item) => `- ${item.paymentId} · vencimento ${item.dueDate}`),
        '',
        `Com erro (serão tentados de novo na próxima execução): ${output.failed.length}`,
        ...output.failed.map((item) => `- ${item.paymentId} · ${item.error}`),
        '',
        `Como agir em cada lista: ${BillingAlertService.ALERTS_GUIDE}#reconciliação-encontrou-divergências`,
      ]);
    }

    return output;
  }

  private async reconcilePayment(
    payment: IPaymentGateway.PaidPayment,
    markerTtlDays: number,
    output: ReconcilePaymentsUseCase.Output,
  ): Promise<void> {
    const eventId = `reconcile-payment#${payment.paymentId}`;

    const { handled, applied, accountId } = await this.billingEventService.apply({
      type: 'PAYMENT_SUCCEEDED',
      eventId,
      externalReference: payment.externalReference,
      paymentId: payment.paymentId,
      subscriptionRef: payment.subscriptionRef,
      checkoutSession: payment.checkoutSession,
      dueDate: payment.dueDate,
      amount: payment.amount,
    }, { skipCoveredPayment: true, eventTtlDays: markerTtlDays });

    if (!handled) {
      await this.rateLimitRepository.markWebhookEvent({ scope: 'webhook-event', key: eventId, ttlDays: markerTtlDays });
      output.unmatched.push({ paymentId: payment.paymentId, dueDate: payment.dueDate });

      return;
    }

    if (applied && accountId) {
      output.activated.push({ paymentId: payment.paymentId, dueDate: payment.dueDate, accountId });
    }
  }

  private async reconcileReversedPayments(
    dueDateFrom: string,
    markerTtlDays: number,
    output: ReconcilePaymentsUseCase.Output,
  ): Promise<void> {
    let reversedPayments: IPaymentGateway.ReversedPayment[];

    try {
      reversedPayments = await this.paymentGateway.listReversedPayments({ dueDateFrom });
    } catch (error) {
      output.failed.push({ paymentId: 'listagem de estornos', error: this.describeError(error) });

      return;
    }

    reversedPayments.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    output.checked += reversedPayments.length;

    for (const payment of reversedPayments) {
      try {
        await this.reconcileReversedPayment(payment, markerTtlDays, output);
      } catch (error) {
        output.failed.push({ paymentId: payment.paymentId, error: this.describeError(error) });
      }
    }
  }

  private async reconcileReversedPayment(
    payment: IPaymentGateway.ReversedPayment,
    markerTtlDays: number,
    output: ReconcilePaymentsUseCase.Output,
  ): Promise<void> {
    const eventId = `reconcile-reversal#${payment.paymentId}`;

    const { handled, applied, accountId } = await this.billingEventService.apply({
      type: 'PAYMENT_REVERSED',
      kind: payment.kind,
      eventId,
      externalReference: payment.externalReference,
      paymentId: payment.paymentId,
      subscriptionRef: payment.subscriptionRef,
      checkoutSession: payment.checkoutSession,
      dueDate: payment.dueDate,
      amount: payment.amount,
    }, { skipReversalAlert: true, eventTtlDays: markerTtlDays });

    if (!handled) {
      await this.rateLimitRepository.markWebhookEvent({ scope: 'webhook-event', key: eventId, ttlDays: markerTtlDays });
      output.unmatched.push({ paymentId: payment.paymentId, dueDate: payment.dueDate });

      return;
    }

    if (applied && accountId) {
      output.reversed.push({ paymentId: payment.paymentId, dueDate: payment.dueDate, accountId });
    }
  }

  private async reconcileUnpaidPayments(
    dueDateFrom: string,
    markerTtlDays: number,
    output: ReconcilePaymentsUseCase.Output,
  ): Promise<void> {
    let unpaidPayments: IPaymentGateway.PaidPayment[];

    try {
      unpaidPayments = await this.paymentGateway.listUnpaidSubscriptionPayments({ dueDateFrom });
    } catch (error) {
      output.failed.push({ paymentId: 'listagem de cobranças não pagas', error: this.describeError(error) });

      return;
    }

    unpaidPayments.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

    for (const payment of unpaidPayments) {
      try {
        const { applied, accountId } = await this.billingEventService.apply({
          type: 'PAYMENT_OVERDUE',
          eventId: `reconcile-unpaid#${payment.paymentId}`,
          externalReference: payment.externalReference,
          paymentId: payment.paymentId,
          subscriptionRef: payment.subscriptionRef,
          checkoutSession: payment.checkoutSession,
          dueDate: payment.dueDate,
        }, { eventTtlDays: markerTtlDays });

        if (applied && accountId) {
          output.pastDue.push({ paymentId: payment.paymentId, dueDate: payment.dueDate, accountId });
        }
      } catch (error) {
        output.failed.push({ paymentId: payment.paymentId, error: this.describeError(error) });
      }
    }
  }

  private async alert(subject: string, lines: string[]): Promise<void> {
    await this.alertGateway.publish({
      subject: `NaCal: ${subject}`,
      message: lines.join('\n'),
    });
  }

  private describeError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

export namespace ReconcilePaymentsUseCase {
  export type Input = {
    lookbackDays?: number;
  };

  export type Output = {
    dueDateFrom: string;
    checked: number;
    activated: Array<{ paymentId: string; dueDate: string; accountId: string }>;
    reversed: Array<{ paymentId: string; dueDate: string; accountId: string }>;
    pastDue: Array<{ paymentId: string; dueDate: string; accountId: string }>;
    unmatched: Array<{ paymentId: string; dueDate: string }>;
    failed: Array<{ paymentId: string; error: string }>;
  };
}
