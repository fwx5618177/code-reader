// ================================
// QuickInput 组件
// 快速输入弹窗，支持多种输入类型
// ================================

import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  X,
  Type,
  Mic,
  Image,
  FileUp,
  Link,
  Send,
  Loader,
  Paperclip,
  Tag,
  ChevronDown,
  StopCircle,
  Trash2,
} from 'lucide-react';
import type { QuickInputType } from '../../types/knowledge';
import { isSingleWebUrl } from '../../lib/knowledge/web-clip';
import { imageFilesOf, isImageFile } from '../../lib/knowledge/note-images';
import { ipcErrorMessage } from '../../lib/utils/ipc-error';
import { useRecordingWaveform } from './useRecordingWaveform';
import styles from './QuickInput.module.scss';

interface QuickInputProps {
  isOpen: boolean;
  onClose: () => void;
  onSubmit: (data: QuickInputData) => void | Promise<void | QuickInputRetry>;
  /** 打开时的初始输入模式 */
  initialMode?: QuickInputType;
  initialImages?: readonly File[];
}

export interface QuickInputRetry {
  files: File[];
  message: string;
  keepDraft: boolean;
}

export interface QuickInputData {
  type: QuickInputType;
  content: string;
  title?: string;
  tags?: string[];
  folderId?: string;
  attachments?: File[];
  /**
   * 本弹窗录制的音频附件及其已知时长（毫秒）：
   * MediaRecorder 生成的 WebM 不含时长，保存时写入条目 metadata
   */
  recordingDurationsMs?: ReadonlyMap<File, number>;
  sourceUrl?: string;
}

interface InputTypeOption {
  type: QuickInputType;
  icon: React.ReactNode;
  label: string;
  placeholder: string;
}

const inputTypes: InputTypeOption[] = [
  {
    type: 'text',
    icon: <Type size={16} />,
    label: '图文',
    placeholder: '写点什么，也可以拖入或粘贴图片…',
  },
  {
    type: 'voice',
    icon: <Mic size={16} />,
    label: '语音',
    placeholder: '点击开始录音...',
  },
  {
    type: 'image',
    icon: <Image size={16} />,
    label: '图片',
    placeholder: '拖拽或粘贴图片...',
  },
  {
    type: 'file',
    icon: <FileUp size={16} />,
    label: '文件',
    placeholder: '拖拽文件到这里...',
  },
  {
    type: 'url',
    icon: <Link size={16} />,
    label: '网址',
    placeholder: '粘贴网址，自动剪藏...',
  },
];

function ImageThumbnail({ file }: { file: File }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!URL.createObjectURL) return;
    const objectUrl = URL.createObjectURL(file);
    setUrl(objectUrl);
    return () => URL.revokeObjectURL(objectUrl);
  }, [file]);
  return url ? <img className={styles.attachmentImage} src={url} alt={file.name} /> : null;
}

const QuickInput: React.FC<QuickInputProps> = ({
  isOpen,
  onClose,
  onSubmit,
  initialMode = 'text',
  initialImages,
}) => {
  const [inputType, setInputType] = useState<QuickInputType>(initialMode);
  const [content, setContent] = useState('');
  const [title, setTitle] = useState('');
  const [tags, setTags] = useState<string[]>([]);
  const [tagInput, setTagInput] = useState('');
  const [attachments, setAttachments] = useState<File[]>([]);
  const [isRecording, setIsRecording] = useState(false);
  const [recordingTime, setRecordingTime] = useState(0);
  /** 已录制的音频附件 → 录音时长（毫秒） */
  const [recordingDurations, setRecordingDurations] = useState<ReadonlyMap<File, number>>(new Map());
  /** 录音中的麦克风音频流，用于绘制实时波形；停止录音后为 null */
  const [recordingStream, setRecordingStream] = useState<MediaStream | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [showTagInput, setShowTagInput] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const saving = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const recordingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  /** 当前录音占用的麦克风流；停止或丢弃录音时关闭全部音轨释放麦克风 */
  const streamRef = useRef<MediaStream | null>(null);
  /** 录音会话序号：关闭弹窗时递增，之前发起的麦克风请求与录音结果一律作废 */
  const recordingSessionRef = useRef(0);
  const autoStartTimerRef = useRef<NodeJS.Timeout | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const waveformRef = useRef<HTMLCanvasElement>(null);

  useRecordingWaveform(waveformRef, recordingStream);

  /**
   * 丢弃进行中的录音（弹窗关闭或卸载时调用）：停止录音器与全部音轨、取消定时器，
   * 并使之后才到达的 getUserMedia 结果与 onstop 回调失效，不会再生成录音附件
   */
  const discardRecording = useCallback(() => {
    recordingSessionRef.current++;
    if (autoStartTimerRef.current) {
      clearTimeout(autoStartTimerRef.current);
      autoStartTimerRef.current = null;
    }
    if (recordingTimerRef.current) {
      clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    const recorder = mediaRecorderRef.current;
    mediaRecorderRef.current = null;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
    audioChunksRef.current = [];
  }, []);

  // 设置初始模式并在打开时聚焦
  useEffect(() => {
    if (isOpen) {
      setInputType(initialMode);

      // 如果以语音模式打开，自动开始录音
      if (initialMode === 'voice') {
        autoStartTimerRef.current = setTimeout(() => {
          autoStartTimerRef.current = null;
          startRecording();
        }, 100);
      } else if (textareaRef.current) {
        setTimeout(() => {
          textareaRef.current?.focus();
        }, 100);
      }
    }
  }, [isOpen, initialMode]);

  useEffect(() => {
    if (isOpen && initialImages?.length) setAttachments([...initialImages]);
  }, [isOpen, initialImages]);

  // 卸载时释放麦克风与定时器
  useEffect(() => discardRecording, [discardRecording]);

  // 重置表单
  const resetForm = useCallback(() => {
    setContent('');
    setTitle('');
    setTags([]);
    setSubmitError('');
    setTagInput('');
    setAttachments([]);
    setRecordingDurations(new Map());
    setIsRecording(false);
    setRecordingStream(null);
    setRecordingTime(0);
    setShowTagInput(false);
  }, []);

  // 关闭时丢弃录音并重置
  useEffect(() => {
    if (!isOpen) {
      discardRecording();
      resetForm();
    }
  }, [isOpen, discardRecording, resetForm]);

  // 提交
  const handleSubmit = useCallback(async () => {
    if (saving.current || (!content.trim() && attachments.length === 0)) return;
    saving.current = true;
    setIsSubmitting(true);
    setSubmitError('');

    try {
      const data: QuickInputData = {
        type: inputType,
        content: content.trim(),
        title: title.trim() || undefined,
        tags: tags.length > 0 ? tags : undefined,
        attachments: attachments.length > 0 ? attachments : undefined,
        recordingDurationsMs: recordingDurations.size > 0 ? recordingDurations : undefined,
        sourceUrl: inputType === 'url' ? content.trim() : undefined,
      };

      const retry = await onSubmit(data);
      if (retry) {
        setAttachments(retry.files);
        if (!retry.keepDraft) {
          setTitle('');
          setContent('');
          setInputType('file');
        }
        setSubmitError(retry.message);
        return;
      }
      resetForm();
      onClose();
    } catch (error) {
      setSubmitError(`保存失败：${ipcErrorMessage(error)}`);
    } finally {
      saving.current = false;
      setIsSubmitting(false);
    }
  }, [attachments, content, inputType, onClose, onSubmit, recordingDurations, resetForm, tags, title]);

  const requestClose = useCallback(() => {
    if (!saving.current) onClose();
  }, [onClose]);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') requestClose();
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        void handleSubmit();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, handleSubmit, requestClose]);

  // 开始录音
  const startRecording = async () => {
    const session = recordingSessionRef.current;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      // 等待授权期间弹窗已关闭：立即释放麦克风
      if (session !== recordingSessionRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      const mediaRecorder = new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;
      streamRef.current = stream;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (event) => {
        audioChunksRef.current.push(event.data);
      };

      // onstop 闭包捕获的是开始时的 recordingTime（恒为 0），时长按起止时间戳计算
      const startedAt = Date.now();
      mediaRecorder.onstop = () => {
        // 录音已被丢弃（弹窗关闭）：音轨已在 discardRecording 中关闭，不再生成附件
        if (session !== recordingSessionRef.current) return;
        const durationMs = Date.now() - startedAt;
        const audioBlob = new Blob(audioChunksRef.current, { type: 'audio/webm' });
        const audioFile = new File([audioBlob], `recording-${Date.now()}.webm`, {
          type: 'audio/webm',
        });
        setAttachments((prev) => [...prev, audioFile]);
        setRecordingDurations((prev) => new Map(prev).set(audioFile, durationMs));
        setContent(`[语音录音 ${formatTime(Math.round(durationMs / 1000))}]`);

        // 停止所有音轨
        stream.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      };

      mediaRecorder.start();
      setIsRecording(true);
      setRecordingStream(stream);

      // 开始计时
      recordingTimerRef.current = setInterval(() => {
        setRecordingTime((prev) => prev + 1);
      }, 1000);
    } catch (error) {
      console.error('开始录音失败:', error);
      alert('无法访问麦克风，请检查权限设置');
    }
  };

  // 停止录音
  const stopRecording = () => {
    if (mediaRecorderRef.current && isRecording) {
      mediaRecorderRef.current.stop();
      setIsRecording(false);
      setRecordingStream(null);

      if (recordingTimerRef.current) {
        clearInterval(recordingTimerRef.current);
        recordingTimerRef.current = null;
      }
    }
  };

  // 格式化时间
  const formatTime = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  };

  const addAttachments = (files: File[]) => {
    if (!files.length || saving.current) return;
    // 将网址和图片收为图文笔记，保留已输入的链接。
    if (inputType === 'text' && !content.trim() && !title.trim() && files.some(file => !isImageFile(file))) setInputType('file');
    else if (inputType === 'url' && files.some(isImageFile)) setInputType('text');
    setAttachments(prev => [...prev, ...files]);
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) =>
    addAttachments(Array.from(e.target.files ?? []));

  // 处理拖放
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    addAttachments(Array.from(e.dataTransfer.files ?? []));
  };

  // 图片与当前正文一起保存；只有单独的链接才进入网页剪藏。
  const handlePaste = (e: React.ClipboardEvent) => {
    const images = imageFilesOf(e.clipboardData);
    if (images.length) {
      if (e.target !== textareaRef.current || !e.clipboardData.getData('text/plain')) e.preventDefault();
      e.stopPropagation();
      addAttachments(images);
      return;
    }
    if (inputType === 'text' && !attachments.length && !content.trim() && isSingleWebUrl(e.clipboardData.getData('text/plain'))) {
      setInputType('url');
    }
  };

  // 移除附件
  const removeAttachment = (index: number) => {
    if (saving.current) return;
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  };

  // 添加标签
  const handleAddTag = () => {
    const trimmedTag = tagInput.trim();
    if (trimmedTag && !tags.includes(trimmedTag)) {
      setTags((prev) => [...prev, trimmedTag]);
      setTagInput('');
    }
  };

  // 移除标签
  const removeTag = (tag: string) => {
    setTags((prev) => prev.filter((t) => t !== tag));
  };

  // 标签输入回车
  const handleTagKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleAddTag();
    }
  };

  if (!isOpen) return null;

  const currentType = inputTypes.find((t) => t.type === inputType)!;

  // 组合标签头部类名
  const tagsHeaderClassName = [styles.tagsHeader, showTagInput ? styles.tagsHeaderRotate : '']
    .filter(Boolean)
    .join(' ');

  return (
    <div className={styles.overlay} onClick={requestClose}>
      <div className={styles.modal} role="dialog" aria-modal="true" aria-label="快速输入" onClick={(e) => e.stopPropagation()}>
        {/* 头部 */}
        <div className={styles.header}>
          <h2>快速输入</h2>
          <button className={styles.closeButton} onClick={requestClose} disabled={isSubmitting} aria-label="关闭">
            <X size={18} />
          </button>
        </div>

        {/* 类型选择器 */}
        <div className={styles.typeSelector}>
          {inputTypes.map((option) => {
            const buttonClassName = [
              styles.typeButton,
              inputType === option.type ? styles.typeButtonActive : '',
            ]
              .filter(Boolean)
              .join(' ');

            return (
              <button
                key={option.type}
                className={buttonClassName}
                onClick={() => setInputType(option.type)}
              >
                {option.icon}
                <span>{option.label}</span>
              </button>
            );
          })}
        </div>

        {/* 内容区域 */}
        <div
          className={styles.contentArea}
          onDrop={handleDrop}
          onDragOver={(e) => e.preventDefault()}
          onPaste={handlePaste}
        >
          {/* 标题输入框（可选） */}
          <input
            type="text"
            className={styles.titleInput}
            placeholder="标题（可选）"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />

          {/* 语音录制 UI */}
          {inputType === 'voice' ? (
            <div className={styles.voiceRecorder}>
              {isRecording ? (
                <>
                  <div className={styles.recordingIndicator}>
                    <span className={styles.pulse} />
                    <span className={styles.time}>{formatTime(recordingTime)}</span>
                  </div>
                  <canvas ref={waveformRef} className={styles.waveform} role="img" aria-label="录音音量" />
                  <button className={styles.stopButton} onClick={stopRecording}>
                    <StopCircle size={24} />
                    <span>停止录音</span>
                  </button>
                </>
              ) : (
                <button className={styles.recordButton} onClick={startRecording}>
                  <Mic size={24} />
                  <span>点击开始录音</span>
                </button>
              )}
            </div>
          ) : (
            /* 文字/网址输入 */
            <textarea
              ref={textareaRef}
              className={styles.contentInput}
              placeholder={currentType.placeholder}
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={inputType === 'url' ? 2 : 5}
            />
          )}

          {/* 附件预览 */}
          {attachments.length > 0 && (
            <div className={styles.attachmentsPreview}>
              {attachments.map((file, index) => (
                <div key={index} className={styles.attachmentItem}>
                  {isImageFile(file) && <ImageThumbnail file={file} />}
                  <span className={styles.attachmentName}>{file.name}</span>
                  <span className={styles.attachmentSize}>{(file.size / 1024).toFixed(1)} KB</span>
                  <button
                    className={styles.removeAttachment}
                    onClick={() => removeAttachment(index)}
                    aria-label={`移除 ${file.name}`}
                  >
                    <Trash2 size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}
          {submitError && <p className={styles.submitError} role="alert">{submitError}</p>}

          {/* 标签 */}
          <div className={styles.tagsSection}>
            <div className={tagsHeaderClassName} onClick={() => setShowTagInput(!showTagInput)}>
              <Tag size={14} />
              <span>标签</span>
              <ChevronDown size={14} />
            </div>

            {showTagInput && (
              <div className={styles.tagsContent}>
                <div className={styles.tagsList}>
                  {tags.map((tag) => (
                    <span key={tag} className={styles.tagItem}>
                      #{tag}
                      <button onClick={() => removeTag(tag)}>
                        <X size={10} />
                      </button>
                    </span>
                  ))}
                </div>
                <input
                  type="text"
                  className={styles.tagInput}
                  placeholder="输入标签，回车添加"
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={handleTagKeyDown}
                  onBlur={handleAddTag}
                />
              </div>
            )}
          </div>
        </div>

        {/* 底部 */}
        <div className={styles.footer}>
          <div className={styles.footerLeft}>
            <button className={styles.attachButton} onClick={() => fileInputRef.current?.click()}>
              <Paperclip size={16} />
              <span>附件</span>
            </button>
            <input ref={fileInputRef} type="file" multiple hidden onChange={handleFileSelect} />
          </div>

          <div className={styles.footerRight}>
            <span className={styles.hint}>⌘ + Enter 提交</span>
            <button
              className={styles.submitButton}
              onClick={handleSubmit}
              disabled={isSubmitting || (!content.trim() && attachments.length === 0)}
            >
              {isSubmitting ? <Loader size={16} className={styles.spin} /> : <Send size={16} />}
              <span>保存</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default QuickInput;
