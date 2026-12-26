import io
import unittest
from unittest.mock import Mock, patch, call
from uuid import uuid4

from traincloud import hdfs


def reply(code, payload=b"{}", location=None):
    response = io.BytesIO(payload)
    response.status = code
    response.getheader = lambda key: location
    return response


def server(*responses):
    conn = Mock()
    conn.getresponse.side_effect = responses
    return conn


class NameNodeFailoverTests(unittest.TestCase):
    def test_private_identity_and_rename_boundary(self):
        a,b = uuid4(),uuid4()
        first,second = hdfs.private_root(a),hdfs.private_root(b)
        with patch("traincloud.hdfs._request",return_value={}) as request:
            with self.assertRaises(hdfs.WebHDFSError):
                hdfs.operation(first,"GETFILESTATUS")
            with hdfs.tenant(a):
                with self.assertRaises(hdfs.WebHDFSError):
                    hdfs.operation(second,"OPEN")
                with self.assertRaises(hdfs.WebHDFSError):
                    hdfs.operation(first+"/data","RENAME","PUT",destination=second+"/data")
                hdfs.operation(first,"GETFILESTATUS")
                self.assertIn("user.name=tc"+a.hex,request.call_args.args[4])
            hdfs.operation("/traincloud/gallery","GETFILESTATUS")
            self.assertIn("user.name=traincloud",request.call_args.args[4])
    @patch("traincloud.hdfs.HTTPConnection")
    def test_skip_standby_without_modifying_it(self, connect):
        standby = server(reply(405))
        active = server(reply(200), reply(200, b'{"boolean":true}'))
        connect.side_effect = [standby, active]
        self.assertTrue(hdfs.operation("/tmp/src", "RENAME", "PUT", destination="/dst")["boolean"])
        standby.request.assert_called_once_with("GET", "/isActive")
        self.assertEqual(active.request.call_args_list[1].args[0], "PUT")
        self.assertIn("destination=%2Fdst", active.request.call_args_list[1].args[1])
        self.assertEqual([c.args[0] for c in connect.call_args_list], list(hdfs.NAMENODES))

    @patch("traincloud.hdfs.HTTPConnection")
    def test_leader_changes_after_probe(self, connect):
        location = f"http://dn-1.{hdfs.DOMAIN}:9864/webhdfs/v1/file?op=OPEN"
        connect.side_effect = [
            server(reply(200), reply(403, b'{"RemoteException":{"exception":"StandbyException"}}')),
            server(reply(200), reply(307, location=location)),
        ]
        self.assertEqual(hdfs.operation("/file", "OPEN"), hdfs.target(location, "/file"))

    @patch("traincloud.hdfs.time.sleep")
    @patch("traincloud.hdfs.HTTPConnection")
    def test_retry_while_neither_is_active(self, connect, sleep):
        connect.side_effect = [server(ConnectionRefusedError()), server(reply(405)),
                               server(reply(200), reply(404))]
        self.assertIsNone(hdfs.operation("/file", "GETFILESTATUS"))
        sleep.assert_called_once()

    @patch("traincloud.hdfs.HTTPConnection")
    def test_permission_denied_does_not_retry(self, connect):
        connect.return_value = server(reply(200), reply(403, b'{"RemoteException":{"exception":"AccessControlException"}}'))
        with self.assertRaisesRegex(hdfs.WebHDFSError, "AccessControlException"):
            hdfs.operation("/file", "OPEN")
        self.assertEqual(connect.call_count, 1)

    @patch("traincloud.hdfs.time.monotonic", side_effect=[0, 1, 62])
    @patch("traincloud.hdfs.HTTPConnection")
    def test_no_leader_times_out(self, connect, clock):
        connect.return_value = server(reply(405))
        with self.assertRaises(TimeoutError):
            hdfs.operation("/file", "OPEN")

    @patch("traincloud.hdfs.HTTPConnection")
    def test_ambiguous_rename_reconciles_destination(self, connect):
        source = Mock()
        source.open.return_value.__enter__ = Mock(return_value=io.BytesIO(b"abc"))
        source.open.return_value.__exit__ = Mock(return_value=False)
        node = server(reply(201))
        connect.return_value = node
        with patch("traincloud.hdfs.operation", side_effect=[
            None, ("dn", "/upload"), {"boolean": False}, {"FileStatus": {"length": 3}}, {"boolean": False}
        ]) as operation:
            hdfs.publish(source, "/destination", 3)
        self.assertEqual(operation.call_args_list[3], call("/destination", "GETFILESTATUS"))
        self.assertEqual(node.request.call_count, 1)
