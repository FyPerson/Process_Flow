import React, { useState, useMemo, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Node as FlowNode } from '@xyflow/react';
import { FlowNodeData } from '../../types/flow';

interface NodeSelectorProps {
    currentNodeId: string;
    allNodes: FlowNode<FlowNodeData>[];
    onSelect: (nodeId: string) => void;
    excludeIds?: string[]; // IDs to exclude from the list (e.g. already related nodes)
}

export function NodeSelector({ currentNodeId, allNodes, onSelect, excludeIds = [] }: NodeSelectorProps) {
    const [isOpen, setIsOpen] = useState(false);
    const [searchTerm, setSearchTerm] = useState('');
    const wrapperRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);
    const [position, setPosition] = useState<{ top: number, left: number, width: number } | null>(null);

    const updatePosition = () => {
        if (wrapperRef.current) {
            const rect = wrapperRef.current.getBoundingClientRect();
            const estimatedHeight = 248;
            const openUpward = rect.bottom + estimatedHeight + 8 > window.innerHeight && rect.top > estimatedHeight;
            setPosition({
                top: openUpward ? Math.max(8, rect.top - estimatedHeight - 4) : rect.bottom + 4,
                left: rect.left,
                width: rect.width,
            });
        }
    };

    useEffect(() => {
        function handleClickOutside(event: MouseEvent) {
            if (wrapperRef.current && wrapperRef.current.contains(event.target as globalThis.Node)) {
                return;
            }
            const dropdown = document.querySelector('.selector-dropdown-portal');
            if (dropdown && dropdown.contains(event.target as globalThis.Node)) {
                return;
            }
            setIsOpen(false);
        }

        function handleKeyDown(event: KeyboardEvent) {
            if (event.isComposing || event.keyCode === 229) return;
            if (event.key === 'Escape') {
                event.stopPropagation();
                setIsOpen(false);
            }
        }

        if (isOpen) {
            document.addEventListener('mousedown', handleClickOutside);
            window.addEventListener('keydown', handleKeyDown);
            window.addEventListener('resize', updatePosition);
            window.addEventListener('scroll', updatePosition, true);
        }

        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            window.removeEventListener('keydown', handleKeyDown);
            window.removeEventListener('resize', updatePosition);
            window.removeEventListener('scroll', updatePosition, true);
        };
    }, [isOpen]);

    // Update position when opening
    useEffect(() => {
        if (isOpen) {
            updatePosition();
            // Auto-focus input when opened
            setTimeout(() => inputRef.current?.focus(), 50);
        }
    }, [isOpen]);

    const availableNodes = useMemo(() => {
        const filtered = allNodes.filter(node =>
            node.id !== currentNodeId &&
            !excludeIds.includes(node.id) &&
            // 移除了 node.type !== 'group' 限制，现在支持分组节点
            String(node.data.label || node.data.name || node.id).toLowerCase().includes(searchTerm.toLowerCase())
        );

        // 分组节点排在前面，便于识别
        return filtered.sort((a, b) => {
            if (a.type === 'group' && b.type !== 'group') return -1;
            if (a.type !== 'group' && b.type === 'group') return 1;
            return 0;
        });
    }, [allNodes, currentNodeId, excludeIds, searchTerm]);

    return (
        <div className="node-selector-wrapper" ref={wrapperRef}>
            <button
                className="add-relation-btn"
                onClick={() => setIsOpen(!isOpen)}
            >
                <span style={{ marginRight: '4px', fontSize: '16px', lineHeight: '1' }}>+</span> 添加关联节点
            </button>

            {isOpen && position && createPortal(
                <div
                    className="selector-dropdown selector-dropdown-portal"
                    style={{
                        position: 'fixed',
                        top: position.top,
                        left: position.left,
                        width: position.width,
                        zIndex: 'var(--z-popover, 1100)',
                    }}
                >
                    <input
                        ref={inputRef}
                        type="text"
                        className="selector-search-input"
                        placeholder="搜索节点名称..."
                        value={searchTerm}
                        onChange={(e) => setSearchTerm(e.target.value)}
                    />
                    <div className="nodes-list">
                        {availableNodes.length === 0 ? (
                            <div className="nodes-list-empty">无匹配节点</div>
                        ) : (
                            availableNodes.map(node => (
                                <div
                                    key={node.id}
                                    className="nodes-list-item"
                                    onClick={() => {
                                        onSelect(node.id);
                                        setIsOpen(false);
                                        setSearchTerm('');
                                    }}
                                >
                                    {node.type === 'group' && <span className="node-type-badge">📁 </span>}
                                    {String(node.data.label || node.data.name || node.id)}
                                </div>
                            ))
                        )}
                    </div>
                </div>,
                document.body
            )}
        </div>
    );
}
