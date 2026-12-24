export type ProviderName = 'woovi' | 'efi' | 'stripe';

export interface CreateChargeInput {
  /** ID interno do pedido (UUID) — usado como correlationID/txid para idempotência */
  orderId: string;
  amountCents: number;
  description: string;
  expiresInSeconds: number;
  customer: {
    name: string;
    email: string;
    phone?: string | null;
    document?: string | null; // CPF ou CNPJ (só dígitos)
  };
  /** 'card' = cartão de crédito (página segura do gateway); padrão Pix */
  method?: 'pix' | 'card';
  /** máximo de parcelas oferecidas no cartão (sem juros para o cliente) */
  cardInstallments?: number;
  /** Stripe: para onde o cliente volta depois de pagar (ou desistir) na página da Stripe */
  returnUrl?: string;
  /** Stripe: moeda e valor que o comprador viu no checkout (centavos daquela moeda). Sem isto, cobra o total em reais. */
  foreign?: { currency: string; amountCents: number }; // centavos da moeda (brl, usd, eur, mxn…)
  /** Stripe: idioma do comprador (a página/os campos da Stripe ficam no mesmo idioma do checkout) */
  lang?: 'pt' | 'en' | 'es' | null;
  /** Stripe: checkout transparente (campos do cartão dentro do checkout) em vez da página da Stripe */
  embedded?: boolean;
  /** Stripe transparente: guarda o cartão na Stripe (cliente + setup_future_usage) para o upsell de 1 clique */
  saveCard?: boolean;
  /** venda de produtor: parte dele vai direto para o recebedor; a comissão fica com a Prime */
  split?: SplitSpec | null;
}

export interface SplitSpec {
  producerCents: number;
  platformCents: number;
  recipient: { pixKey?: string; account?: string; document?: string; name?: string };
}

export interface CreatedCharge {
  chargeId: string;
  pixCode: string; // copia e cola (BR Code)
  qrImage: string | null; // URL ou data URI da imagem
  expiresAt: Date;
  /** cartão: página segura do gateway para o cliente digitar o cartão */
  cardUrl?: string | null;
  /** Stripe transparente: segredo da cobrança que o navegador usa para confirmar o cartão (só para quem criou o pedido) */
  clientSecret?: string | null;
  /** o que foi enviado ao gateway para dividir a venda */
  splitInfo?: Record<string, unknown> | null;
}

export type ChargeStatus = 'pending' | 'paid' | 'expired' | 'refunded' | 'unknown';

export interface ChargeInfo {
  chargeId: string;
  status: ChargeStatus;
  paidAmountCents?: number;
}

/**
 * Contrato comum a todos os gateways PIX. Para adicionar um novo provedor,
 * implemente esta interface e registre em providers/index.ts.
 */
export interface PixProvider {
  readonly name: ProviderName;
  isConfigured(): boolean;
  createCharge(input: CreateChargeInput): Promise<CreatedCharge>;
  getCharge(chargeId: string): Promise<ChargeInfo>;
}
