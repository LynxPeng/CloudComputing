import unittest
from datetime import datetime, timezone
from traincloud.infrastructure import PATHS, normalize

class InfrastructureTests(unittest.TestCase):
    def resources(self):
        rows={key:{'status':'ok','items':[]} for key in PATHS}
        rows['nodes']['items']=[{'metadata':{'name':'gpu-node'}, 'status':{'allocatable':{'cpu':'24','memory':'16Gi','nvidia.com/gpu.shared':'2','pods':'110'},'nodeInfo':{'kernelVersion':'6.6-microsoft-standard-WSL2'},'conditions':[{'type':'Ready','status':'True'}]}}]
        return rows

    def test_metrics_quantities_and_finished_jobs_release_gpu(self):
        rows=self.resources()
        rows['node_metrics']['items']=[{'metadata':{'name':'gpu-node'},'timestamp':'2026-12-05T00:00:00Z','usage':{'cpu':'500000000n','memory':'2Gi'}}]
        for phase in ['Running','Succeeded','Failed']:
            rows['pods']['items'].append({'metadata':{'name':phase,'namespace':'test'},'spec':{'nodeName':'gpu-node','containers':[{'resources':{'limits':{'nvidia.com/gpu.shared':1}}}]},'status':{'phase':phase}})
        data=normalize(rows)
        node=data['nodes'][0]
        self.assertEqual(node['cpu_used'], .5)
        self.assertEqual(node['memory_used'], 2147483648)
        self.assertEqual(node['gpu']['nvidia.com/gpu.shared'], {'allocatable':2,'requested':1})
        self.assertEqual(node['environment'], 'WSL2')
        self.assertIsNone(data['pods'][0]['cpu_used'])
        rows['node_metrics']={'status':'unavailable','items':[]}
        self.assertIsNone(normalize(rows)['nodes'][0]['cpu_used'])

    def test_hardware_snapshot_stale_readings_are_not_reported_as_live(self):
        rows=self.resources()
        rows['hardware']={'status':'ok','items':[{'updated_at':datetime.now(timezone.utc).isoformat(),'nodes':[{'name':'gpu-node','cpu_model':'CPU example','gpus':[{'name':'GPU example','utilization':25,'memory_used':1024,'memory_total':2048,'temperature':50}]}]}]}
        node=normalize(rows)['nodes'][0]
        self.assertEqual(node.get('cpu_model'),'CPU example')
        self.assertEqual(node['devices'][0]['utilization'],25)
        rows['hardware']['items'][0]['updated_at']='2020-01-01T00:00:00Z'
        snapshot=normalize(rows)
        self.assertEqual(snapshot['sources']['hardware'],'stale')
        self.assertEqual(snapshot['nodes'][0]['devices'],[])
