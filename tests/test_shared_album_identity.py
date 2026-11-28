"""A shared series or omnibus tag is not the title of every book in it."""
import unittest
from pathlib import Path
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

from local_identity import identify, revalidate, settled, summary, title_forms
from public_research import PublicResearch


class SharedAlbumIdentityTests(unittest.TestCase):
    root = Path('library')
    author = 'Jane Writer'
    album = 'Adventures on the Tide'
    title = 'The Glass Compass'
    author_folder = root / author

    def candidate(self, title=None, file_count=1):
        title = title or self.title
        folder = self.author_folder / title
        members = []
        for position in range(1, file_count + 1):
            stem = f'{title} {position}' if file_count > 1 else title
            path = folder / f'{stem}.m4b'
            tags = {'title': stem, 'album': self.album, 'artist': self.author, 'track': str(position)}
            members.append({'path': str(path), 'filename': path.name, 'track': position, 'metadata': {'tags': tags}})
        return {'members': members, 'id': 'private-fixture', 'fingerprint': 'private-fixture-fingerprint'}

    def index(self, other_title='The Lantern Watch', other_author=None):
        other = str(self.author_folder / other_title)
        return {'readers': [], 'keys': {}, 'spellings': {}, 'sibling_albums': {str(self.author_folder): {other: self.album}},
                'folder_books': {other: {self.album: [other_author or self.author]}}}

    def identify(self, row, index=None, siblings=()):
        return identify(row, str(self.root), list(siblings), index=self.index() if index is None else index)

    def test_distinct_local_titles_do_not_become_album_aliases(self):
        for title, file_count in ((self.title, 2), ('The Lantern Watch', 1), ('The Silver Fleet', 1)):
            with self.subTest(title=title):
                row = self.candidate(title, file_count)
                index = self.index(other_title='The River Pilot')
                record = self.identify(row, index)
                self.assertTrue(record['accepted'], record)
                self.assertEqual(record['shared_album'], self.album)
                self.assertEqual(title_forms(record), [title])
                with self.assertRaisesRegex(ValueError, 'Local identity evidence changed'):
                    revalidate(row, str(self.root), summary(record), [], index={})

    def test_shared_label_requires_other_authorized_evidence(self):
        row = self.candidate()
        indexes = ({}, self.index(other_author='John Other'), self.index(other_title=f'{self.title} 2'))
        for index in indexes:
            with self.subTest(index=index):
                self.assertEqual(self.identify(row, index)['fields']['title']['value'], self.album)
        other = Path(row['members'][0]['path']).with_name('extra.m4b')
        self.assertNotIn('shared_album', self.identify(row, siblings=({'tags': {}, 'filename': other.name, 'path': str(other)},)))
        row['members'][0]['metadata']['tags']['title'] = 'Some Other Book'
        self.assertNotIn('shared_album', self.identify(row))

    def test_series_requires_separate_research_evidence(self):
        row = self.candidate()
        research = PublicResearch(Mock(database=None), leads=[], local_index='unused')
        research.lookup_before_review = False
        research._siblings = Mock(return_value=([], self.index()))
        research.with_names = Mock(side_effect=lambda _row, _root, local: local)
        research._gap_fill = Mock(return_value={'closed': [], 'unfilled': ['series']})
        missing = research.lookup(row, str(self.root))
        self.assertTrue(any('numbered series' in reason for reason in missing['reasons']))
        research.with_names.side_effect = lambda _row, _root, local: settled(local, self.title, self.author, 'entered', {'author'})
        author_only = research.lookup(row, str(self.root))
        self.assertIn('series', research._gap_fill.call_args.args[0]['gaps'])
        self.assertTrue(any('numbered series' in reason for reason in author_only['reasons']))
        research.with_names.side_effect = lambda _row, _root, local: settled(local, self.title, self.author, 'approved', {'author'})
        self.assertEqual(research.lookup(row, str(self.root))['reasons'], [])
        research.with_names.side_effect = lambda _row, _root, local: local
        research._gap_fill.return_value = {'closed': [], 'unfilled': [], 'series': {
            'name': 'Adventures on the Tide', 'number': '2', 'provider': 'goodreads',
            'source_url': 'https://www.goodreads.com/book/show/42', 'number_from': 'source'}}
        result = research.lookup(row, str(self.root))
        self.assertEqual(result['reasons'], [])
        self.assertEqual((result['review']['title'], result['review']['series'], result['review']['number']),
                         (self.title, self.album, '2'))

    def test_fantlab_mixed_series_counts_novel_and_collections_as_distinct_books(self):
        self.album = 'Приключения на волнах'
        series = 'Adventures on the Tide'
        works = {11: ('Стеклянный компас', 'The Glass Compass', 1, 'novel'),
                 12: ('Сторожевой фонарь', 'The Lantern Watch', 3, 'collection'),
                 13: ('Серебряный флот', 'The Silver Fleet', 3, 'collection')}
        parent = {'work_id': 50, 'work_name': self.album, 'work_type_id': 4}
        children = [{'work_id': 11, 'work_type_id': 1, 'deep': 1}, {'work_id': 12, 'work_type_id': 3, 'deep': 1},
                    {'work_id': 20, 'work_type_id': 45, 'deep': 2}, {'work_id': 21, 'work_type_id': 45, 'deep': 1},
                    {'work_id': 13, 'work_type_id': 3, 'deep': 1}, {'work_id': 99, 'work_type_id': 4, 'deep': 1, 'plus': 1}]
        mismatched_author = set()

        def response(url, _stop, _budget):
            parts = urlsplit(url)
            self.assertEqual(parts.hostname, 'api.fantlab.ru')
            if parts.path == '/search-works':
                query = parse_qs(parts.query)['q'][0]
                return [{'work_id': work_id, 'rusname': native, 'all_autor_name': self.author}
                        for work_id, (native, _original, _kind, _label) in works.items() if query == native]
            number = int(parts.path.split('/')[2])
            if number == 50:
                return parent | {'work_name_orig': series, 'lang_code': 'en', 'children': children}
            native, original, kind, label = works[number]
            author = 'John Other' if number in mismatched_author else self.author
            return {'work_id': number, 'work_name': native, 'work_name_orig': original, 'work_type_id': kind,
                    'work_type_name': label, 'lang_code': 'en', 'parents': {'cycles': [[parent]]},
                    'authors': [{'type': 'autor', 'name': author, 'name_orig': author}]}

        client = Mock(database=None)
        client.json.side_effect = response
        client.receipt.return_value = {}
        research = PublicResearch(client, leads=[], local_index='unused')
        research.lookup_before_review = False
        research.with_names = Mock(side_effect=lambda _row, _root, local: local)
        for method in ('_series_goodreads', '_wikidata_book', '_series_publisher', '_series_litres'):
            setattr(research, method, Mock(return_value=None))
        for position, (native, original, _kind, _label) in enumerate(works.values(), 1):
            with self.subTest(native=native):
                sibling = next(values[0] for values in works.values() if values[0] != native)
                research._siblings = Mock(return_value=([], self.index(other_title=sibling)))
                result = research.lookup(self.candidate(native), str(self.root))
                self.assertEqual(result['reasons'], [])
                self.assertEqual((result['review']['title'], result['review']['series'], result['review']['number']),
                                 (original, series, str(position)))
                self.assertEqual(result['metadata_facts']['series_source']['url'], 'https://fantlab.ru/work50')
        mismatched_author.add(13)
        self.assertTrue(any('numbered series' in reason for reason in research.lookup(
            self.candidate(works[13][0]), str(self.root))['reasons']))
        mismatched_author.clear()
        children.insert(1, {'work_id': 23, 'work_type_id': 2, 'deep': 1})
        self.assertTrue(any('numbered series' in reason for reason in research.lookup(
            self.candidate(works[13][0]), str(self.root))['reasons']))


if __name__ == '__main__':
    unittest.main()
