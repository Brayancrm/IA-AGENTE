'use client';

import React, { useEffect, useRef, useState } from 'react';
import { ref, push, set } from 'firebase/database';
import { ref as storageRef, uploadBytes, getDownloadURL } from 'firebase/storage';
import { useFirebase } from '../hooks/useFirebase';
import SimpleEmailHtmlEditor, { DEFAULT_EMAIL_HTML } from './SimpleEmailHtmlEditor';

const DEFAULT_SIGNATURE = { url: '', width: 220, align: 'center', place: 'bottom' };

function readSignature(raw) {
  if (!raw || typeof raw !== 'object' || !raw.url) return { ...DEFAULT_SIGNATURE };
  const width = Math.min(560, Math.max(60, parseInt(raw.width, 10) || 220));
  const align = ['left', 'center', 'right'].includes(raw.align) ? raw.align : 'center';
  const place = raw.place === 'top' ? 'top' : 'bottom';
  return { url: String(raw.url), width, align, place };
}

async function compressSignatureFile(file) {
  if (typeof createImageBitmap !== 'function') return file;
  const bitmap = await createImageBitmap(file);
  const maxW = 1200;
  const scale = Math.min(1, maxW / bitmap.width);
  const w = Math.max(1, Math.round(bitmap.width * scale));
  const h = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, w, h);
  const keepPng = file.type === 'image/png' || file.type === 'image/webp' || file.type === 'image/gif';
  const type = keepPng ? 'image/png' : 'image/jpeg';
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, 0.88));
  if (bitmap.close) bitmap.close();
  return blob || file;
}

/**
 * Modal de criar/editar template de email.
 * Estado 100% local enquanto digita — evita perda de foco.
 */
export default function EmailTemplateModal({
  isOpen,
  onClose,
  template,
  database,
  showToast,
  t,
  userId
}) {
  const [name, setName] = useState('');
  const [subject, setSubject] = useState('');
  const [html, setHtml] = useState(DEFAULT_EMAIL_HTML);
  const [editorKey, setEditorKey] = useState(0);
  const [signature, setSignature] = useState({ ...DEFAULT_SIGNATURE });
  const [uploadingSignature, setUploadingSignature] = useState(false);
  const signatureInputRef = useRef(null);
  const { storage } = useFirebase();

  useEffect(() => {
    if (!isOpen) return;
    setName(template?.name || '');
    setSubject(template?.subject || '');
    setHtml(template?.html || template?.body?.html || DEFAULT_EMAIL_HTML);
    setSignature(readSignature(template?.signature));
    setEditorKey((k) => k + 1);
  }, [isOpen, template]);

  if (!isOpen) return null;

  const onSignatureFile = async (file) => {
    if (!file) return;
    if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type)) {
      showToast?.('Usa uma imagem PNG, JPG, WEBP ou GIF.', 'error');
      return;
    }
    if (file.size > 4 * 1024 * 1024) {
      showToast?.('A imagem da assinatura pode ter no máximo 4MB.', 'error');
      return;
    }
    if (!storage || !userId) {
      showToast?.('Não foi possível enviar a imagem. Entra outra vez e tenta de novo.', 'error');
      return;
    }
    setUploadingSignature(true);
    try {
      let blob = file;
      try {
        blob = await compressSignatureFile(file);
      } catch (compressError) {
        console.warn('assinatura sem compressão:', compressError.message);
      }
      const ext = blob.type === 'image/png' ? 'png' : 'jpg';
      const path = `email-assets/${userId}/signatures/${Date.now()}.${ext}`;
      const fileRef = storageRef(storage, path);
      await uploadBytes(fileRef, blob, {
        contentType: blob.type || 'image/jpeg',
        cacheControl: 'public, max-age=31536000'
      });
      const url = await getDownloadURL(fileRef);
      setSignature((prev) => ({ ...prev, url }));
    } catch (error) {
      console.error('assinatura:', error);
      showToast?.(error.message || 'Erro ao enviar a imagem da assinatura', 'error');
    } finally {
      setUploadingSignature(false);
    }
  };

  const choiceStyle = (active) => ({
    padding: '8px 12px',
    borderRadius: 8,
    border: active ? '1px solid #10b981' : '1px solid rgba(255,255,255,0.15)',
    background: active ? 'rgba(16,185,129,0.15)' : 'transparent',
    color: active ? '#6ee7b7' : '#d1d5db',
    cursor: 'pointer',
    fontWeight: 600,
    fontSize: '0.85rem'
  });

  const saveTemplate = async () => {
    if (!database) {
      showToast(t?.('toast.databaseUnavailable') || 'Base de dados indisponível', 'error');
      return;
    }
    if (!name.trim() || !subject.trim()) {
      showToast(t?.('toast.templateNameSubjectRequired') || 'Nome e assunto obrigatórios', 'error');
      return;
    }
    const finalHtml = String(html || '').trim();
    if (!finalHtml) {
      showToast('O HTML do email é obrigatório', 'error');
      return;
    }

    try {
      const templateToSave = {
        name: name.trim(),
        subject: subject.trim(),
        html: finalHtml,
        body: { html: finalHtml },
        signature: signature.url ? readSignature(signature) : null,
        createdAt: template?.createdAt || new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };

      if (template?.id) {
        await set(ref(database, `email_templates/${template.id}`), templateToSave);
        showToast(t?.('toast.templateUpdated') || 'Template atualizado', 'success');
      } else {
        await set(push(ref(database, 'email_templates')), templateToSave);
        showToast(t?.('toast.templateCreated') || 'Template criado', 'success');
      }
      onClose();
    } catch (error) {
      console.error('❌ Erro ao salvar template:', error);
      showToast(
        `${t?.('toast.flowTemplateSaveError') || 'Erro'}: ${error.message || t?.('toast.unknownError') || ''}`,
        'error'
      );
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
        backgroundColor: 'rgba(0, 0, 0, 0.9)',
        backdropFilter: 'blur(8px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 10000,
        padding: '20px'
      }}
      onClick={onClose}
    >
      <div
        style={{
          backgroundColor: '#1a1f36',
          borderRadius: '24px',
          padding: '32px',
          maxWidth: '95vw',
          maxHeight: '95vh',
          width: '100%',
          height: '100%',
          boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
          border: '1px solid rgba(16, 185, 129, 0.2)',
          position: 'relative',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden'
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div style={{ marginBottom: '24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <h2 style={{ fontSize: '1.875rem', fontWeight: '700', color: '#ffffff', margin: 0 }}>
            {template ? 'Editar Template' : 'Criar Template'}
          </h2>
          <button
            type="button"
            onClick={onClose}
            style={{
              backgroundColor: 'transparent',
              border: 'none',
              color: '#9ca3af',
              fontSize: '1.5rem',
              cursor: 'pointer',
              width: '32px',
              height: '32px'
            }}
          >
            ×
          </button>
        </div>

        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: '16px', paddingRight: 4 }}>
          <div>
            <label style={{ display: 'block', fontWeight: '600', marginBottom: '8px', color: '#ffffff' }}>
              Nome do Template
            </label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ex: Boas-vindas"
              autoComplete="off"
              style={{
                width: '100%',
                padding: '12px 16px',
                borderRadius: '12px',
                border: '2px solid rgba(255,255,255,0.1)',
                backgroundColor: '#0f1419',
                color: '#ffffff',
                fontSize: '1rem',
                boxSizing: 'border-box',
                outline: 'none'
              }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontWeight: '600', marginBottom: '8px', color: '#ffffff' }}>
              Assunto do Email
            </label>
            <input
              type="text"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Ex: Bem-vindo ao {{companyName}}!"
              autoComplete="off"
              style={{
                width: '100%',
                padding: '12px 16px',
                borderRadius: '12px',
                border: '2px solid rgba(255,255,255,0.1)',
                backgroundColor: '#0f1419',
                color: '#ffffff',
                fontSize: '1rem',
                boxSizing: 'border-box',
                outline: 'none'
              }}
            />
            <p style={{ fontSize: '0.75rem', color: '#9ca3af', marginTop: '4px', margin: 0 }}>
              Variáveis: {'{{clientName}}'}, {'{{clientEmail}}'}, {'{{companyName}}'}
            </p>
          </div>

          <div style={{ border: '1px solid rgba(255,255,255,0.1)', borderRadius: 12, padding: 14 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, alignItems: 'center', marginBottom: 10 }}>
              <label style={{ fontWeight: 600, color: '#ffffff', margin: 0 }}>Assinatura</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  onClick={() => signatureInputRef.current?.click()}
                  disabled={uploadingSignature}
                  style={choiceStyle(false)}
                >
                  {uploadingSignature ? 'A enviar…' : signature.url ? 'Trocar imagem' : 'Anexar imagem'}
                </button>
                {signature.url ? (
                  <button
                    type="button"
                    onClick={() => setSignature((prev) => ({ ...prev, url: '' }))}
                    style={{ ...choiceStyle(false), color: '#fca5a5', borderColor: 'rgba(248,113,113,0.45)' }}
                  >
                    Remover
                  </button>
                ) : null}
              </div>
            </div>
            <input
              ref={signatureInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              style={{ display: 'none' }}
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                onSignatureFile(file);
              }}
            />
            <p style={{ fontSize: '0.75rem', color: '#9ca3af', margin: '0 0 10px' }}>
              A imagem entra no email enviado, no sítio e com a largura que escolheres. A altura acompanha a proporção.
            </p>
            {signature.url ? (
              <>
                <div
                  style={{
                    background: '#0f1419',
                    borderRadius: 10,
                    padding: 12,
                    marginBottom: 12,
                    textAlign: signature.align
                  }}
                >
                  <img
                    src={signature.url}
                    alt="Pré-visualização da assinatura"
                    style={{ width: signature.width, maxWidth: '100%', height: 'auto', display: 'inline-block' }}
                  />
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
                  <label style={{ color: '#d1d5db', fontSize: '0.85rem', display: 'flex', alignItems: 'center', gap: 8 }}>
                    Largura
                    <input
                      type="range"
                      min={60}
                      max={560}
                      value={signature.width}
                      onChange={(e) => setSignature((prev) => ({ ...prev, width: Number(e.target.value) }))}
                    />
                    <input
                      type="number"
                      min={60}
                      max={560}
                      value={signature.width}
                      onChange={(e) =>
                        setSignature((prev) => ({
                          ...prev,
                          width: Math.min(560, Math.max(60, parseInt(e.target.value, 10) || 60))
                        }))
                      }
                      style={{
                        width: 72,
                        padding: '6px 8px',
                        borderRadius: 8,
                        border: '1px solid rgba(255,255,255,0.15)',
                        background: '#0f1419',
                        color: '#fff'
                      }}
                    />
                    px
                  </label>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {[
                      ['left', 'Esquerda'],
                      ['center', 'Centro'],
                      ['right', 'Direita']
                    ].map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setSignature((prev) => ({ ...prev, align: id }))}
                        style={choiceStyle(signature.align === id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: 6 }}>
                    {[
                      ['top', 'No início'],
                      ['bottom', 'No final']
                    ].map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setSignature((prev) => ({ ...prev, place: id }))}
                        style={choiceStyle(signature.place === id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
              </>
            ) : null}
          </div>

        <div style={{ display: 'flex', flexDirection: 'column', height: 460, flexShrink: 0 }}>
          <label style={{ display: 'block', fontWeight: '600', marginBottom: '8px', color: '#ffffff' }}>
            Corpo do Email
          </label>
          <p style={{ fontSize: '0.8rem', color: '#9ca3af', margin: '0 0 8px' }}>
            Escreve à esquerda, ou usa <strong style={{ color: '#93c5fd' }}>Importar HTML</strong> para colar
            designs do BeeFree / Really Good Emails.
          </p>
          <div
            style={{
              flex: 1,
              minHeight: 0,
              border: '1px solid rgba(255,255,255,0.1)',
              borderRadius: '12px',
              overflow: 'hidden'
            }}
          >
            <SimpleEmailHtmlEditor
              key={editorKey}
              value={html}
              onChange={setHtml}
              height="100%"
              userId={userId}
            />
          </div>
        </div>
        </div>

        <div style={{ display: 'flex', gap: '12px', marginTop: '16px', flexShrink: 0 }}>
          <button
            type="button"
            onClick={onClose}
            style={{
              flex: 1,
              backgroundColor: '#6b7280',
              color: 'white',
              padding: '12px 24px',
              borderRadius: '12px',
              border: 'none',
              cursor: 'pointer',
              fontWeight: '600',
              fontSize: '1rem'
            }}
          >
            Cancelar
          </button>
          <button
            type="button"
            onClick={saveTemplate}
            style={{
              flex: 1,
              background: 'linear-gradient(135deg, #10b981 0%, #059669 100%)',
              color: 'white',
              padding: '12px 24px',
              borderRadius: '12px',
              border: 'none',
              cursor: 'pointer',
              fontWeight: '600',
              fontSize: '1rem',
              boxShadow: '0 4px 12px rgba(16, 185, 129, 0.3)'
            }}
          >
            {template ? 'Atualizar Template' : 'Salvar Template'}
          </button>
        </div>
      </div>
    </div>
  );
}
