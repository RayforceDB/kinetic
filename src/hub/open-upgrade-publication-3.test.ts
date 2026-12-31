import {test} from 'bun:test';
import cases from './open-upgrade-publication.cases';
import {part} from './testing';

cases(part(test,3,3));
