import type { PersonalSendStatus, WhatsAppConnectionStatus } from '@stickerwave/contracts';

const ptStates: Record<WhatsAppConnectionStatus, string> = {
  DISCONNECTED: 'Desconectado', CONNECTING: 'Conectando…', WAITING_QR: 'Aguardando pareamento',
  CONNECTED: 'Conectado', RECONNECTING: 'Reconectando…', LOGGED_OUT: 'Sessão revogada no celular',
  ERROR: 'A conexão falhou',
};
const enStates: Record<WhatsAppConnectionStatus, string> = {
  DISCONNECTED: 'Disconnected', CONNECTING: 'Connecting…', WAITING_QR: 'Waiting to pair',
  CONNECTED: 'Connected', RECONNECTING: 'Reconnecting…', LOGGED_OUT: 'Session revoked on your phone',
  ERROR: 'Connection failed',
};
const ptSends: Record<PersonalSendStatus, string> = {
  PROCESSING: 'Processando a mídia…', SENDING: 'Enviando ao WhatsApp…',
  RELAYED: 'Encaminhada ao WhatsApp. Confirme a entrega com o destinatário.',
  FAILED: 'O processamento falhou antes do envio.',
  UNKNOWN: 'Resultado incerto. Confira a conversa antes de tentar outro envio.',
};
const enSends: Record<PersonalSendStatus, string> = {
  PROCESSING: 'Processing media…', SENDING: 'Sending to WhatsApp…',
  RELAYED: 'Relayed to WhatsApp. Confirm delivery with the recipient.',
  FAILED: 'Processing failed before sending.',
  UNKNOWN: 'Outcome unknown. Check the conversation before attempting another send.',
};

export const personalWhatsAppCopy = {
  pt: {
    title: 'Seu WhatsApp', connect: 'Conectar WhatsApp', reconnect: 'Reconectar WhatsApp',
    refreshQr: 'Gerar novo QR', unlink: 'Desvincular WhatsApp', cancel: 'Cancelar',
    consent: 'Autorizo a vinculação desta conta ao StickerWave para enviar minhas figurinhas. A integração é não oficial e a sessão de dispositivo vinculado pode conceder acesso além do envio. Posso revogar o acesso no celular.',
    scan: 'No celular, abra WhatsApp → Aparelhos conectados → Conectar um aparelho e escaneie o QR.',
    qr: 'Código QR de vinculação do WhatsApp', waiting: 'Buscando status…',
    unavailable: 'A conexão individual com WhatsApp está indisponível.',
    actionFailed: 'Não foi possível concluir a operação. Tente novamente.',
    confirmUnlink: 'Remover as credenciais do StickerWave? Se o dispositivo continuar listado no WhatsApp, desconecte-o em Aparelhos conectados.',
    unverified: 'O envio nativo de figurinhas com som ainda não foi homologado para esta integração.',
    experimental: 'Figurinhas com som em modo experimental. A reprodução depende da versão e da conta do destinatário.',
    recipient: 'Destinatário em formato internacional', recipientConsent: 'Tenho autorização do destinatário para enviar esta figurinha.',
    noVisual: 'Adicione mídia ou texto visível à composição.',
    renderFailed: 'Não foi possível preparar a composição neste navegador.',
    invalid: 'Verifique o número e a mídia da composição.',
    oversized: 'A composição excede o limite de upload.',
    rateLimited: 'Limite de envios atingido. Aguarde antes de tentar novamente.',
    preparing: 'Preparando a composição…', checkSend: 'Verificar envio',
    export: 'Abrir opções de exportação', states: ptStates, sends: ptSends,
  },
  en: {
    title: 'Your WhatsApp', connect: 'Connect WhatsApp', reconnect: 'Reconnect WhatsApp',
    refreshQr: 'Generate a new QR code', unlink: 'Unlink WhatsApp', cancel: 'Cancel',
    consent: 'I authorize StickerWave to link this account to send my stickers. This integration is unofficial, and a linked device session can grant access beyond sending. I can revoke access from my phone.',
    scan: 'On your phone, open WhatsApp → Linked devices → Link a device and scan the QR code.',
    qr: 'WhatsApp device linking QR code', waiting: 'Checking status…',
    unavailable: 'Individual WhatsApp connections are unavailable.',
    actionFailed: 'The operation could not be completed. Try again.',
    confirmUnlink: 'Remove the credentials from StickerWave? If the device is still listed in WhatsApp, disconnect it under Linked devices.',
    unverified: 'Native sound sticker sending has yet to be verified for this integration.',
    experimental: 'Sound stickers are experimental. Playback depends on the recipient’s version and account.',
    recipient: 'Recipient in international format', recipientConsent: 'The recipient has agreed to receive this sticker.',
    noVisual: 'Add visible media or text to the composition.',
    renderFailed: 'This browser could not prepare the composition.',
    invalid: 'Check the recipient number and composition media.',
    oversized: 'The composition exceeds the upload limit.',
    rateLimited: 'Send limit reached. Wait before trying again.',
    preparing: 'Preparing the composition…', checkSend: 'Check send status',
    export: 'Open export options', states: enStates, sends: enSends,
  },
};
