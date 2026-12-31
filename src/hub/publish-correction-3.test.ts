import {test} from 'bun:test';
import cases from './publish-correction.cases';
import {part} from './testing';

cases(part(test,3,3));
