import { memo, useState, useEffect, useRef, useCallback } from 'react';
import { Node, useReactFlow } from '@xyflow/react';
import { FlowNodeData, Screenshot, DatabaseTable, NodeUpdateParams, NodeUpdateFields } from '../../types/flow';
import { NodeStyleEditor } from './NodeStyleEditor';
import { ScreenshotManager } from './ScreenshotManager';
import { DatabaseTableEditor } from './DatabaseTableEditor';
import { normalizeColor } from '../../utils/colorUtils';
import { SYSTEM_STATUS_OPTIONS, supportsSystemStatus } from '../../utils/systemStatus';
import { getIframeUrl } from '../../config/iframeMapping';
import { SelectedElement } from './index';
import { BufferedInput } from '../common/BufferedInput';
import { NodeSelector } from './NodeSelector';
import { Card } from '../ui';
import { computeAbsoluteNodeCenter, computeCompensatedCenter } from '../FlowCanvas/quickSearchUtils';
import { estimateNodeHeight } from '../../utils/nodeAutoSize';

interface NodePropertiesPanelProps {
    selectedElement: SelectedElement;
    onNodeChange: (id: string, updates: NodeUpdateParams) => void;
    onViewScreenshot: (s: Screenshot) => void;
    onOpenPageSelector: () => void;
    screenshots: Screenshot[];
    setScreenshots: (s: Screenshot[]) => void;
    allNodes?: Node<FlowNodeData>[];
    /** P3D-2 step 4：当前用户是否可编辑此节点。
     *  false → 用 fieldset disabled 把所有输入禁用；tab 切换仍可用（属性/外观/数据浏览）。
     *  与 NodeDetailPanel 顶部横幅协同，横幅说明"不可编辑原因 + 标废弃指引"。 */
    canEdit: boolean;
}

export const NodePropertiesPanel = memo(function NodePropertiesPanel({
    selectedElement,
    onNodeChange,
    onViewScreenshot,
    onOpenPageSelector,
    screenshots,
    setScreenshots,
    allNodes = [],
    canEdit,
}: NodePropertiesPanelProps) {
    // State Management
    const [nodeName, setNodeName] = useState('');
    const [nodeDescription, setNodeDescription] = useState('');
    const [relatedNodeIds, setRelatedNodeIds] = useState<string[]>([]);
    const [nodeWidth, setNodeWidth] = useState<number | undefined>(undefined);
    const [nodeHeight, setNodeHeight] = useState<number | undefined>(undefined);
    const [nodeWidthStr, setNodeWidthStr] = useState('');
    const [nodeHeightStr, setNodeHeightStr] = useState('');

    const { setCenter, getZoom } = useReactFlow();

    // Node Style
    const [nodeFontSize, setNodeFontSize] = useState(14);
    const [nodeFontSizeStr, setNodeFontSizeStr] = useState('14');
    const [nodeFontColor, setNodeFontColor] = useState('#000000');
    const [nodeFontFamily, setNodeFontFamily] = useState('微软雅黑');
    const [nodeFontWeight, setNodeFontWeight] = useState(400);
    const [nodeBackgroundColor, setNodeBackgroundColor] = useState('#ffffff');
    const [nodeBorderColor, setNodeBorderColor] = useState('#cbd5e1');
    const [nodeBorderWidth, setNodeBorderWidth] = useState(1);

    // Extras
    const [databaseTables, setDatabaseTables] = useState<DatabaseTable[]>([]);

    // Refs
    const editingInputRef = useRef<HTMLElement | null>(null);

    // Synchronization
    useEffect(() => {
        if (selectedElement.type !== 'node') return;

        const data = selectedElement.data;
        const node = selectedElement.node;

        setNodeName(data.name || (typeof data.label === 'string' ? data.label : '') || '');
        setNodeDescription((typeof data.description === 'string' ? data.description : '') || '');
        setRelatedNodeIds(data.relatedNodeIds || []);

        // Screenshots are managed by parent to handle page selector callback
        // But tables are local here
        const dbTables = data.detailConfig?.databaseTables ||
            (Array.isArray(data.databaseTables) ? data.databaseTables as DatabaseTable[] : []);
        setDatabaseTables(dbTables);

        if (node) {
            setNodeWidth(node.style?.width as number | undefined);
            setNodeHeight(node.style?.height as number | undefined);
            setNodeWidthStr(node.style?.width ? String(node.style.width) : '');
            setNodeHeightStr(node.style?.height ? String(node.style.height) : '');

            setNodeFontSize(Number(node.style?.fontSize) || 14);
            setNodeFontSizeStr(String(Number(node.style?.fontSize) || 14));

            setNodeFontColor(normalizeColor(typeof node.style?.color === 'string' ? node.style.color : '') || '#000000');
            setNodeFontFamily((typeof node.style?.fontFamily === 'string' ? node.style.fontFamily : '') || '微软雅黑');
            setNodeFontWeight(Number(node.style?.fontWeight) || 400);

            // Sync background color
            // Check data.backgroundColor first for decision/data nodes
            if ((data.type === 'decision' || data.type === 'data') && data.backgroundColor) {
                setNodeBackgroundColor(data.backgroundColor);
            } else {
                setNodeBackgroundColor(normalizeColor(typeof node.style?.backgroundColor === 'string' ? node.style.backgroundColor : '') || '#ffffff');
            }

            setNodeBorderColor(normalizeColor(typeof node.style?.borderColor === 'string' ? node.style.borderColor : '') || '#cbd5e1');
            setNodeBorderWidth(Number(node.style?.borderWidth) || 1);
        }
    }, [selectedElement]);

    const commitNodeChanges = useCallback((
        updatedFields: Partial<FlowNodeData> = {},
        updatedStyle: React.CSSProperties = {}
    ) => {
        if (selectedElement.type !== 'node') return;

        const newDataUpdates: Partial<FlowNodeData> & NodeUpdateFields = {};
        // Cast unknown from index signature to expected types

        const label = updatedFields.label as string | undefined;
        const name = updatedFields.name as string | undefined; // 添加名称提取
        const description = updatedFields.description as string | undefined;

        if (label !== undefined) newDataUpdates.label = label;
        if (name !== undefined) newDataUpdates.name = name; // 添加名称更新
        if (description !== undefined) newDataUpdates.description = description;

        if (updatedFields.screenshots) {
            const screenshots = updatedFields.screenshots as Screenshot[];
            newDataUpdates.screenshots = screenshots;
            newDataUpdates.detailConfig = {
                ...(selectedElement.data.detailConfig || {}),
                screenshots: screenshots
            };
        }
        if (updatedFields.databaseTables) {
            const tables = updatedFields.databaseTables as DatabaseTable[];
            newDataUpdates.databaseTables = tables;
            newDataUpdates.detailConfig = {
                ...(selectedElement.data.detailConfig || {}),
                databaseTables: tables
            };
        }

        const currentStyle = selectedElement.node?.style || {};
        const newStyle = {
            ...currentStyle,
            ...updatedStyle
        };

        Object.keys(newStyle).forEach(key => {
            const styleKey = key as keyof React.CSSProperties;
            if (newStyle[styleKey] === undefined) {
                delete newStyle[styleKey];
            }
        });

        onNodeChange(selectedElement.data.id, {
            data: newDataUpdates,
            style: newStyle
        });
    }, [selectedElement, onNodeChange]);


    const handleAddRelatedNode = (targetId: string) => {
        if (!canEdit) return;
        if (!relatedNodeIds.includes(targetId)) {
            const newIds = [...relatedNodeIds, targetId];
            setRelatedNodeIds(newIds);
            onNodeChange(selectedElement.data.id, {
                data: {
                    relatedNodeIds: newIds
                }
            });
        }
    };

    const handleRemoveRelatedNode = (targetId: string) => {
        if (!canEdit) return;
        const newIds = relatedNodeIds.filter(id => id !== targetId);
        setRelatedNodeIds(newIds);
        onNodeChange(selectedElement.data.id, {
            data: {
                relatedNodeIds: newIds
            }
        });
    };

    const handleKeyDown = (e: React.KeyboardEvent) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
            e.preventDefault();
            (e.currentTarget as HTMLElement).blur();
        }
    };

    const handleNodeClick = (nodeId: string) => {
        const node = allNodes.find(n => n.id === nodeId);
        if (node) {
            const nodeCenter = computeAbsoluteNodeCenter(node, allNodes);
            const zoom = getZoom();
            const rawPanelW = parseFloat(
                getComputedStyle(document.documentElement).getPropertyValue('--detail-panel-width').trim(),
            );
            const panelWidth = Number.isFinite(rawPanelW) && rawPanelW > 0 ? rawPanelW : 360;
            const target = computeCompensatedCenter({
                nodeCenter,
                targetZoom: zoom,
                panelVisible: true,
                panelWidth,
            });
            setCenter(target.x, target.y, { zoom, duration: 500 });
        }
    };

    const [activeTab, setActiveTab] = useState<'properties' | 'style' | 'data'>('properties');

    // 选中对象是点击时的快照，撤销/重做时 ID 不变，状态要读当前节点。
    const currentNode = selectedElement.type === 'node'
        ? allNodes.find(n => n.id === selectedElement.data.id)
        : undefined;

    return (
        <>
            <div className="panel-tabs">
                <button
                    className={`tab-item ${activeTab === 'properties' ? 'active' : ''}`}
                    onClick={() => setActiveTab('properties')}
                >
                    属性
                </button>
                <button
                    className={`tab-item ${activeTab === 'style' ? 'active' : ''}`}
                    onClick={() => setActiveTab('style')}
                >
                    外观
                </button>
                <button
                    className={`tab-item ${activeTab === 'data' ? 'active' : ''}`}
                    onClick={() => setActiveTab('data')}
                >
                    数据
                </button>
            </div>

            {/* P3D-2 step 4：fieldset disabled={!canEdit} 兜底所有 input/select/textarea/button
                浏览器原生 disabled 比逐个加 disabled 属性可靠（含 ScreenshotManager、NodeStyleEditor 等子组件）
                tabs 切换在 fieldset 外部，所以不可编辑用户仍能浏览三个 tab。 */}
            <fieldset disabled={!canEdit} className="panel-fieldset">
            <div className="tab-content">
                {activeTab === 'properties' && (
                    <>
                        <Card title="基础属性">
                            <div className="panel-form-stack">
                                <div className="info-item">
                                    <span className="info-label">名称</span>
                                    <BufferedInput
                                        type="text"
                                        className="info-input"
                                        value={nodeName}
                                        onCommit={(value) => {
                                            setNodeName(value);
                                            commitNodeChanges({ name: value });
                                        }}
                                        placeholder="节点名称"
                                    />
                                </div>
                                {currentNode && supportsSystemStatus(currentNode.data.type) && (
                                    <div className="info-item">
                                        <span className="info-label">系统现状</span>
                                        <div className="system-status-options" role="radiogroup" aria-label="系统现状">
                                            {SYSTEM_STATUS_OPTIONS.map(({ value, label }) => (
                                                <label key={label}>
                                                    <input
                                                        type="radio"
                                                        name="systemStatus"
                                                        value={value ?? 'unmarked'}
                                                        checked={currentNode.data.systemStatus === value}
                                                        onChange={() => onNodeChange(currentNode.id, { data: { systemStatus: value } })}
                                                    />
                                                    {label}
                                                </label>
                                            ))}
                                        </div>
                                        <small className="system-status-hint">
                                            {currentNode.data.systemStatus === 'trace'
                                                ? '系统仅留有记录，未在系统内实际操作或已停用。'
                                                : '选择“未标注”可恢复节点原有配色。'}
                                        </small>
                                    </div>
                                )}
                                <div className="info-item">
                                    <span className="info-label">描述</span>
                                    <textarea
                                        className="info-textarea"
                                        value={nodeDescription}
                                        onChange={e => setNodeDescription(e.target.value)}
                                        onBlur={() => commitNodeChanges({ description: nodeDescription })}
                                        onKeyDown={(e) => {
                                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                                            if (e.key === 'Enter' && !e.shiftKey) {
                                                e.preventDefault();
                                                e.currentTarget.blur();
                                            }
                                        }}
                                        placeholder="节点详细描述..."
                                        rows={3}
                                    />
                                </div>
                            </div>
                        </Card>

                        <Card title="关联节点">
                            <div className="related-nodes-container">
                                {relatedNodeIds.length > 0 && (
                                    <div className="related-list">
                                        {relatedNodeIds.map(id => {
                                            const node = allNodes.find(n => n.id === id);
                                            return (
                                                <div key={id} className="related-tag">
                                                    <span
                                                        className="related-tag-text clickable"
                                                        title={String(node?.data?.label || node?.data?.name || id)}
                                                        onClick={() => handleNodeClick(id)}
                                                    >
                                                        {String(node?.data?.label || node?.data?.name || id)}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        className="related-tag-remove"
                                                        onClick={() => handleRemoveRelatedNode(id)}
                                                        title="移除关联"
                                                        aria-label="移除关联"
                                                    >×</button>
                                                </div>
                                            );
                                        })}
                                    </div>
                                )}
                                <NodeSelector
                                    currentNodeId={selectedElement.data.id}
                                    allNodes={allNodes}
                                    onSelect={handleAddRelatedNode}
                                    excludeIds={relatedNodeIds}
                                />
                            </div>
                        </Card>
                    </>
                )}

                {activeTab === 'style' && (
                    <NodeStyleEditor
                        nodeType={selectedElement.data.type}
                        // Dims
                        width={nodeWidth}
                        height={nodeHeight}
                        widthStr={nodeWidthStr}
                        heightStr={nodeHeightStr}
                        onWidthChange={(v, s) => {
                            setNodeWidth(v);
                            setNodeWidthStr(s);
                            if (v !== undefined) commitNodeChanges({}, { width: v });
                        }}
                        onHeightChange={(v, s) => {
                            setNodeHeight(v);
                            setNodeHeightStr(s);
                            if (v !== undefined) commitNodeChanges({}, { height: v });
                        }}
                        onCommitDimension={() => commitNodeChanges()}
                        onAutoHeight={() => {
                            if (selectedElement.type !== 'node') return;
                            const targetNode = currentNode ?? selectedElement.node;
                            const currentW =
                                nodeWidth ??
                                (typeof targetNode?.measured?.width === 'number'
                                    ? targetNode.measured.width
                                    : typeof targetNode?.width === 'number'
                                        ? targetNode.width
                                        : 180);
                            const recommended = estimateNodeHeight({
                                text: nodeName,
                                width: currentW,
                                fontSize: nodeFontSize,
                                nodeType: selectedElement.data.type,
                            });
                            setNodeHeight(recommended);
                            setNodeHeightStr(String(recommended));
                            commitNodeChanges({}, { height: recommended });
                        }}
                        // Font
                        fontSize={nodeFontSize}
                        fontSizeStr={nodeFontSizeStr}
                        fontColor={nodeFontColor}
                        fontFamily={nodeFontFamily}
                        fontWeight={nodeFontWeight}
                        onFontSizeChange={(v, s) => {
                            setNodeFontSize(v);
                            setNodeFontSizeStr(s);
                            if (v && !isNaN(v)) commitNodeChanges({}, { fontSize: v });
                        }}
                        onCommitFontSize={() => commitNodeChanges()}
                        onFontColorChange={(v) => { setNodeFontColor(v); commitNodeChanges({}, { color: v }); }}
                        onFontFamilyChange={(v) => { setNodeFontFamily(v); commitNodeChanges({}, { fontFamily: v }); }}
                        onFontWeightChange={(v) => { setNodeFontWeight(v); commitNodeChanges({}, { fontWeight: v }); }}
                        // Bg & Border
                        backgroundColor={nodeBackgroundColor}
                        borderColor={nodeBorderColor}
                        borderWidth={nodeBorderWidth}
                        onBackgroundColorChange={(v) => { setNodeBackgroundColor(v); commitNodeChanges({}, { backgroundColor: v }); }}
                        onBorderColorChange={(v) => { setNodeBorderColor(v); commitNodeChanges({}, { borderColor: v }); }}
                        onBorderWidthChange={(v) => { setNodeBorderWidth(v); commitNodeChanges({}, { borderWidth: v }); }}
                        // Refs
                        editingInputRef={editingInputRef}
                        onInputFocus={(e) => { editingInputRef.current = e.currentTarget; }}
                        onInputBlur={() => { editingInputRef.current = null; }}
                        handleKeyDown={handleKeyDown}
                    />
                )}

                {activeTab === 'data' && (
                    <>
                        <ScreenshotManager
                            screenshots={screenshots}
                            onScreenshotsChange={(newScreenshots) => {
                                setScreenshots(newScreenshots);
                                commitNodeChanges({ screenshots: newScreenshots });
                            }}
                            onViewScreenshot={onViewScreenshot}
                            onOpenPageSelector={onOpenPageSelector}
                            getComponentUrl={getIframeUrl}
                        />

                        <DatabaseTableEditor
                            tables={databaseTables}
                            onTablesChange={(newTables) => {
                                setDatabaseTables(newTables);
                                commitNodeChanges({ databaseTables: newTables });
                            }}
                        />
                    </>
                )}
            </div>
            </fieldset>
        </>
    );
});
