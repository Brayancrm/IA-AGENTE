'use client';

import React, { useState } from 'react';

const BACKEND_URL =
  (typeof process !== 'undefined' && process.env?.NEXT_PUBLIC_BACKEND_URL) ||
  'https://ia-agente-production.up.railway.app';

async function readJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    const snippet = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);
    throw new Error(snippet || `Resposta inválida do servidor (HTTP ${response.status})`);
  }
}

export default function SendEmailModal({
  isOpen,
  onClose,
  template,
  users,
  user,
  showToast,
  t
}) {
  const [selectedUsers, setSelectedUsers] = useState([]);
  const [sending, setSending] = useState(false);
  const [sendAll, setSendAll] = useState(false);
  const [errorText, setErrorText] = useState('');

  if (!isOpen || !template) return null;

  const handleSend = async () => {
    if (!sendAll && selectedUsers.length === 0) {
      showToast(t('toast.selectAtLeastOneRecipient'), 'error');
      return;
    }

    setSending(true);
    setErrorText('');
    try {
      const recipients = sendAll ? 'all' : selectedUsers;
      const response = await fetch(`${BACKEND_URL}/api/email/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          templateId: template.id,
          recipients,
          userId: user?.uid
        })
      });

      const data = await readJson(response);
      const sentCount = Number(data.sentCount) || 0;
      const failedCount = Number(data.failedCount) || 0;
      const firstError = data.errors?.[0]
        ? `${data.errors[0].email}: ${data.errors[0].error}`
        : data.error;

      if (!response.ok || data.success === false || sentCount === 0) {
        throw new Error(firstError || data.error || t('toast.unknownError'));
      }

      if (failedCount > 0) {
        showToast(
          `${t('toast.emailSentCount', { count: sentCount })} ${failedCount} falharam${firstError ? `: ${firstError}` : ''}`,
          'error'
        );
      } else {
        showToast(t('toast.emailSentCount', { count: sentCount }), 'success');
      }
      onClose();
    } catch (error) {
      console.error('Erro ao enviar email:', error);
      const message = error.message || t('toast.unknownError');
      setErrorText(message);
      showToast(`${t('toast.emailSendError')}: ${message}`, 'error');
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.8)',
        backdropFilter: 'blur(8px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10001,
        padding: '20px'
      }}
      onClick={onClose}
    >
      <div
        style={{
          backgroundColor: '#1a1f36',
          borderRadius: '24px',
          padding: '32px',
          maxWidth: '600px',
          width: '100%',
          boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
          border: '1px solid rgba(16, 185, 129, 0.2)',
          position: 'relative'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ marginBottom: '24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ fontSize: '1.875rem', fontWeight: '700', color: '#ffffff', margin: 0 }}>
            Enviar Email
          </h2>
          <button
            onClick={onClose}
            style={{
              backgroundColor: 'transparent',
              border: 'none',
              color: '#9ca3af',
              fontSize: '1.5rem',
              cursor: 'pointer',
              width: '32px',
              height: '32px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: '8px'
            }}
          >
            ×
          </button>
        </div>

        <div style={{ marginBottom: '20px' }}>
          <p style={{ color: '#ffffff', marginBottom: '12px', fontWeight: '600' }}>
            Template: {template.name}
          </p>
          <p style={{ color: '#9ca3af', fontSize: '0.875rem', marginBottom: '20px' }}>
            Assunto: {template.subject}
          </p>
        </div>

          {errorText ? (
            <p style={{ color: '#fecaca', background: 'rgba(239,68,68,0.15)', border: '1px solid rgba(239,68,68,0.45)', borderRadius: 12, padding: '12px 14px', marginBottom: 16, lineHeight: 1.45 }}>
              {errorText}
            </p>
          ) : null}

          <div style={{ marginBottom: '20px' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '12px', color: '#ffffff', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={sendAll}
              onChange={(e) => {
                setSendAll(e.target.checked);
                if (e.target.checked) setSelectedUsers([]);
              }}
              style={{ width: '18px', height: '18px', cursor: 'pointer' }}
            />
            <span>Enviar para todos os usuários</span>
          </label>

          {!sendAll && (
            <div style={{ maxHeight: '300px', overflowY: 'auto', border: '1px solid rgba(255,255,255,0.1)', borderRadius: '8px', padding: '12px' }}>
              {users && users.length > 0 ? (
                users.map((u) => (
                  <label key={u.uid || u.id} style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '8px', color: '#ffffff', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selectedUsers.includes(u.uid || u.id)}
                      onChange={(e) => {
                        const id = u.uid || u.id;
                        if (e.target.checked) {
                          setSelectedUsers([...selectedUsers, id]);
                        } else {
                          setSelectedUsers(selectedUsers.filter((item) => item !== id));
                        }
                      }}
                      style={{ width: '18px', height: '18px', cursor: 'pointer' }}
                    />
                    <span>{u.name || u.email} ({u.email})</span>
                  </label>
                ))
              ) : (
                <p style={{ color: '#9ca3af', fontSize: '0.875rem' }}>Nenhum usuário encontrado</p>
              )}
            </div>
          )}
        </div>

        <div style={{ display: 'flex', gap: '12px' }}>
          <button
            onClick={onClose}
            disabled={sending}
            style={{
              flex: 1,
              backgroundColor: '#6b7280',
              color: 'white',
              padding: '12px 24px',
              borderRadius: '12px',
              border: 'none',
              cursor: sending ? 'not-allowed' : 'pointer',
              fontWeight: '600',
              fontSize: '1rem',
              opacity: sending ? 0.5 : 1
            }}
          >
            Cancelar
          </button>
          <button
            onClick={handleSend}
            disabled={sending}
            style={{
              flex: 1,
              background: sending ? '#6b7280' : 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
              color: 'white',
              padding: '12px 24px',
              borderRadius: '12px',
              border: 'none',
              cursor: sending ? 'not-allowed' : 'pointer',
              fontWeight: '600',
              fontSize: '1rem',
              transition: 'all 0.2s ease',
              boxShadow: sending ? 'none' : '0 4px 12px rgba(16, 185, 129, 0.3)'
            }}
          >
            {sending ? 'Enviando...' : 'Enviar Email'}
          </button>
        </div>
      </div>
    </div>
  );
}
