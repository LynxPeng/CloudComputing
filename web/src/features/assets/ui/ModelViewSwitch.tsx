import { Segmented } from 'antd';
import { BranchesOutlined, UnorderedListOutlined } from '@ant-design/icons';

export function ModelViewSwitch({ tree, onChange }: { tree: boolean; onChange: () => void }) {
  return (
    <Segmented
      block
      value={tree ? 'tree' : 'assets'}
      onChange={onChange}
      options={[
        { value: 'tree', label: '分支图', icon: <BranchesOutlined /> },
        { value: 'assets', label: '资产列表', icon: <UnorderedListOutlined /> },
      ]}
    />
  );
}
