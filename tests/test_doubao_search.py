import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import unittest
from unittest import mock

import doubao_web_search as search
import server


class DoubaoSearchTests(unittest.TestCase):
    def test_credentials_read_existing_agent_plan_profile(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'config.yaml'
            path.write_text('default_profile: plan\nprofiles:\n  plan:\n    type: agent-plan\n    api_key: test-plan-key\n')
            with mock.patch.dict(os.environ, {'SEEDUPLEX_ARK_CONFIG':str(path)}, clear=True):
                key, source = search.search_credentials()
        self.assertEqual(key, 'test-plan-key')
        self.assertEqual(source, 'arkcli:plan')

    def test_speech_or_platform_key_is_not_selected_as_plan_key(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'config.yaml'
            path.write_text('default_profile: platform\nprofiles:\n  platform:\n    type: platform\n    api_key: test-platform-key\n')
            with mock.patch.dict(os.environ, {'SEEDUPLEX_ARK_CONFIG':str(path),'SEEDUPLEX_DOUBAO_PROFILE':'platform'}, clear=True):
                with self.assertRaises(RuntimeError):
                    search.search_credentials()

    def test_explicit_search_environment_precedes_profile_storage(self):
        with mock.patch.dict(os.environ, {'ASK_ECHO_SEARCH_INFINITY_API_KEY':'test-search-key'}, clear=True):
            self.assertEqual(search.search_credentials(), ('test-search-key','ASK_ECHO_SEARCH_INFINITY_API_KEY'))

    def test_official_request_contract_keeps_key_out_of_argv(self):
        response = {'ResponseMetadata':{'RequestId':'request-1'},'Result':{'WebResults':[]}}
        completed = subprocess.CompletedProcess([], 0, json.dumps(response).encode()+b'\n200', b'')
        with mock.patch.object(search, 'search_credentials', return_value=('test-secret','test')), mock.patch.object(search.subprocess, 'run', return_value=completed) as request:
            search._request('北京今天的天气')
        command = request.call_args.args[0]
        self.assertNotIn('test-secret', ' '.join(command))
        config = request.call_args.kwargs['input'].decode()
        self.assertIn('open.feedcoopapi.com/search_api/web_search', config)
        self.assertIn('Authorization: Bearer test-secret', config)
        payload = json.loads(json.loads(next(line[7:] for line in config.splitlines() if line.startswith('data = '))))
        self.assertEqual(payload['Query'], '北京今天的天气')
        self.assertEqual(payload['Filter'], {'NeedContent':True,'NeedUrl':True})
        self.assertEqual(payload['QueryControl'], {'QueryRewrite':True})
        self.assertNotIn('--insecure', command)

    def test_auth_failure_is_explicit_and_does_not_retry_or_expose_key(self):
        data = {'ResponseMetadata':{'Error':{'Message':'denied test-secret'}}}
        completed = subprocess.CompletedProcess([],0,json.dumps(data).encode()+b'\n403',b'')
        with mock.patch.object(search, 'search_credentials', return_value=('test-secret','test')), mock.patch.object(search.subprocess,'run',return_value=completed) as request:
            with self.assertRaises(RuntimeError) as error:
                search._request('weather')
        self.assertIn('403',str(error.exception))
        self.assertNotIn('test-secret',str(error.exception))
        self.assertEqual(request.call_count,1)

    def test_native_results_keep_provider_and_sources_and_deduplicate(self):
        data={'ResponseMetadata':{'RequestId':'request-2'},'Result':{'WebResults':[
            {'Title':'气象局','Url':'https://example.com/weather','Snippet':'天气预报','SiteName':'气象局','PublishTime':'2026-12-08'},
            {'Title':'重复','Url':'https://example.com/weather'},
            {'Title':'非网页','Url':'file:///etc/passwd'},
        ]}}
        with mock.patch.object(search,'_request',return_value=data):
            raw,count=search.search_doubao('weather')
        result=json.loads(raw)
        self.assertEqual(count,1)
        self.assertEqual(result['provider'],'豆包搜索')
        self.assertEqual(result['results'][0]['publish_time'],'2026-12-08')
        self.assertEqual(result['request_id'],'request-2')

    def test_invalid_query_never_reaches_provider(self):
        with mock.patch.object(search,'_request') as request:
            for query in ['', ' ', None, 'x'*101]:
                with self.assertRaises(ValueError):search.search_doubao(query)
        request.assert_not_called()

    def test_native_tool_batch_preserves_call_ids_in_order(self):
        session=server.Session({'api_key':'test','web_search_enabled':True})
        self.addCleanup(session.close)
        messages=[];done=threading.Event();client=mock.Mock()
        def sent(event):
            messages.append(event)
            if event['type']=='conversation.item.create':done.set()
        client.send_json.side_effect=sent;session.client=client
        calls=[{'call_id':'weather','name':'web_search','arguments':'{"query":"weather"}'}, {'call_id':'news','name':'web_search','arguments':'{"query":"news"}'}]
        with mock.patch.object(server,'search_doubao',return_value=(json.dumps({'results':[{'title':'天气','url':'https://example.com'}]}),1)) as web:
            session.dispatch_tool_calls({'type':'response.function_call_arguments.done','items':calls})
            self.assertTrue(done.wait(2))
        self.assertEqual(web.call_count,2)
        outputs=[event for event in messages if event['type']=='conversation.item.create']
        self.assertEqual(len(outputs),1)
        self.assertEqual([item['call_id'] for item in outputs[0]['items']],['weather','news'])
        self.assertFalse(any(event['type']=='response.create' for event in messages))

    def test_disabled_tool_does_not_call_doubao(self):
        session=server.Session({'api_key':'test','web_search_enabled':False})
        self.addCleanup(session.close)
        with mock.patch.object(server,'search_doubao') as provider:
            result=session._run_tool('disabled','web_search','{"query":"news"}')
        provider.assert_not_called()
        self.assertEqual(json.loads(result['content'][0]['text'])['error']['code'],'tool_disabled')
